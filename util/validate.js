import dns from "node:dns/promises";
import net from "node:net";

export const INVALID_URL_ERROR = "Invalid URL. Only HTTP and HTTPS URLs are supported.";
export const PRIVATE_HOST_ERROR = "Requests to private or local addresses are not allowed.";
export const CREDENTIALS_URL_ERROR = "Credentials in the image URL are not allowed.";
const DNS_RESOLUTION_ERROR = "Unable to resolve the remote host.";
const DNS_LOOKUP_TIMEOUT_MS = 2_000;

// ---------------------------------------------------------------------------
// Address policy
//
// The proxy only ever connects to addresses that are plausibly *public
// internet* hosts. The policy is deliberately explicit and table-driven so it
// can be audited against the IANA special-purpose registries:
//   https://www.iana.org/assignments/iana-ipv4-special-registry/
//   https://www.iana.org/assignments/iana-ipv6-special-registry/
//   https://www.iana.org/assignments/ipv6-address-space/
//
// IPv4: every IANA special-purpose block that is not a globally routable
// unicast range is rejected. Everything else is allowed.
//
// IPv6: only 2000::/3 (the IANA-designated global-unicast space) is a
// candidate at all; every address outside it is rejected. Inside 2000::/3 the
// special-purpose carve-outs below are rejected, and everything else stays
// allowed. This is NOT a blanket block of allocated IPv6 space.
//
// IPv6 forms that embed an IPv4 address (IPv4-mapped, NAT64, 6to4) are judged
// by the embedded IPv4 address instead, because a gateway would forward there.
// A few more-specific allocations inside broad IANA special-purpose ranges are
// globally reachable; those exceptions are listed separately and take
// precedence over the parent deny ranges.
// ---------------------------------------------------------------------------
export const ALLOWED_IPV4_CIDRS = Object.freeze([
  ["192.0.0.9/32", "Port Control Protocol Anycast (globally reachable)"],
  ["192.0.0.10/32", "TURN Anycast (globally reachable)"],
]);

export const BLOCKED_IPV4_CIDRS = Object.freeze([
  ["0.0.0.0/8", "'This network' (RFC 1122)"],
  ["10.0.0.0/8", "Private use (RFC 1918)"],
  ["100.64.0.0/10", "Shared address space / CGNAT (RFC 6598)"],
  ["127.0.0.0/8", "Loopback (RFC 1122)"],
  ["169.254.0.0/16", "Link-local, incl. cloud metadata (RFC 3927)"],
  ["172.16.0.0/12", "Private use (RFC 1918)"],
  ["192.0.0.0/24", "IETF protocol assignments (RFC 6890)"],
  ["192.0.2.0/24", "Documentation, TEST-NET-1 (RFC 5737)"],
  ["192.88.99.0/24", "Deprecated 6to4 relay anycast (RFC 7526)"],
  ["192.168.0.0/16", "Private use (RFC 1918)"],
  ["198.18.0.0/15", "Benchmarking (RFC 2544)"],
  ["198.51.100.0/24", "Documentation, TEST-NET-2 (RFC 5737)"],
  ["203.0.113.0/24", "Documentation, TEST-NET-3 (RFC 5737)"],
  ["224.0.0.0/4", "Multicast (RFC 5771)"],
  ["240.0.0.0/4", "Reserved for future use, incl. broadcast (RFC 1112)"],
]);

// Carve-outs *inside* 2000::/3. Addresses outside 2000::/3 are rejected by
// the global-unicast rule in isPrivateIpv6() and are not repeated here (that
// includes e.g. 5f00::/16, the SRv6 SID block from RFC 9602).
export const IPV6_GLOBAL_UNICAST_CIDR = "2000::/3";
export const ALLOWED_IPV6_CIDRS = Object.freeze([
  ["2001:1::1/128", "Port Control Protocol Anycast (globally reachable)"],
  ["2001:1::2/128", "TURN Anycast (globally reachable)"],
  ["2001:1::3/128", "DNS-SD Service Registration Protocol Anycast (globally reachable)"],
  ["2001:3::/32", "Automatic Multicast Tunneling (globally reachable)"],
  ["2001:4:112::/48", "AS112-v6 (globally reachable)"],
  ["2001:20::/28", "ORCHIDv2 (globally reachable)"],
  ["2001:30::/28", "Drone Remote ID Protocol Entity Tags (globally reachable)"],
]);
export const BLOCKED_IPV6_CIDRS = Object.freeze([
  ["2001::/23", "IETF protocol assignments: Teredo, benchmarking, ORCHID, AMT, ... (RFC 2928)"],
  ["2001:db8::/32", "Documentation (RFC 3849)"],
  ["3fff::/20", "Documentation (RFC 9637)"],
]);

function buildBlockList(entries, family) {
  const list = new net.BlockList();
  for (const [cidr] of entries) {
    const [address, prefix] = cidr.split("/");
    list.addSubnet(address, Number(prefix), family);
  }
  return list;
}

const ALLOWED_IPV4 = buildBlockList(ALLOWED_IPV4_CIDRS, "ipv4");
const BLOCKED_IPV4 = buildBlockList(BLOCKED_IPV4_CIDRS, "ipv4");
const GLOBAL_UNICAST_IPV6 = buildBlockList([[IPV6_GLOBAL_UNICAST_CIDR]], "ipv6");
const ALLOWED_IPV6 = buildBlockList(ALLOWED_IPV6_CIDRS, "ipv6");
const BLOCKED_IPV6 = buildBlockList(BLOCKED_IPV6_CIDRS, "ipv6");

function expandIpv6(value) {
  let address = value.toLowerCase();
  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    const octets = address.slice(lastColon + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    const high = (octets[0] << 8) | octets[1];
    const low = (octets[2] << 8) | octets[3];
    address = `${address.slice(0, lastColon)}:${high.toString(16)}:${low.toString(16)}`;
  }
  const parts = address.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts[1] ? parts[1].split(":") : [];
  if (left.some((x) => !/^[0-9a-f]{1,4}$/.test(x)) || right.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  const missing = 8 - left.length - right.length;
  if (parts.length === 1 ? missing !== 0 : missing < 1) return null;
  return [...left, ...(parts.length === 2 ? Array(missing).fill("0") : []), ...right].map((x) => parseInt(x || "0", 16));
}

function isPrivateIpv6(value) {
  // expandIpv6 returns exactly 8 groups or null; null fails closed.
  const groups = expandIpv6(value);
  if (!groups) return true;
  const toIpv4 = (high, low) => [high >>> 8, high & 255, low >>> 8, low & 255].join(".");

  // IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96) and 6to4 (2002::/16)
  // embed an IPv4 address that a gateway would forward to; judge them by that
  // address so e.g. ::ffff:169.254.169.254 cannot slip past the filter.
  if (groups.slice(0, 5).every((x) => x === 0) && groups[5] === 0xffff) {
    return isPrivateAddress(toIpv4(groups[6], groups[7]), 4);
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((x) => x === 0)) {
    return isPrivateAddress(toIpv4(groups[6], groups[7]), 4);
  }
  if (groups[0] === 0x2002) return isPrivateAddress(toIpv4(groups[1], groups[2]), 4);

  // Default-deny outside IPV6_GLOBAL_UNICAST_CIDR (2000::/3). This covers
  // unspecified, loopback, deprecated IPv4-compatible (::/96), local-use NAT64
  // (64:ff9b:1::/48), discard (100::/64), ULA (fc00::/7), link-local (fe80::/10),
  // deprecated site-local (fec0::/10) and multicast (ff00::/8).
  const text = groups.map((x) => x.toString(16)).join(":");
  if (!GLOBAL_UNICAST_IPV6.check(text, "ipv6")) return true;
  if (ALLOWED_IPV6.check(text, "ipv6")) return false;
  return BLOCKED_IPV6.check(text, "ipv6");
}

// `family` is net.isIP(address): 4 or 6. Anything else fails closed. Callers
// that already know the family (DNS records, the URL parser) pass it on, so
// the address is not classified again from its text.
function isPrivateAddress(address, family) {
  if (family === 4) {
    if (ALLOWED_IPV4.check(address, "ipv4")) return false;
    return BLOCKED_IPV4.check(address, "ipv4");
  }
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

export function isPrivateIp(value) {
  const address = String(value).trim().replace(/^\[/, "").replace(/\]$/, "");
  return isPrivateAddress(address, net.isIP(address));
}

const PRIVATE_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "local", "ip6-localhost", "ip6-loopback"]);
// `family` is net.isIP(hostname): 4 or 6 for an IP literal, 0 for a name.
function isPrivateHost(hostname, family) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  // RFC 6761: every *.localhost name is loopback, whatever the resolver says.
  if (PRIVATE_HOSTNAMES.has(host) || host.endsWith(".localhost")) return true;
  return family !== 0 && isPrivateAddress(host, family);
}

function parseHttpUrl(value) {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
    return url;
  } catch { return null; }
}

// Internal building block of resolveAndValidateRemoteUrl(). Every hop,
// including the first, goes through it, so the proxy has exactly one
// URL/literal-host policy path instead of a separate pre-fetch copy.
function validateRemoteUrl(value) {
  const url = parseHttpUrl(value);
  if (!url) return { valid: false, error: INVALID_URL_ERROR, statusCode: 400 };
  // `user:pass@host` would be sent upstream as an Authorization header and would
  // be stored in the public CDN cache key, so such URLs are refused outright.
  if (url.username || url.password) return { valid: false, error: CREDENTIALS_URL_ERROR, statusCode: 400 };
  // URL#hostname keeps the brackets on IPv6 literals ("[2606:4700::1111]"), which
  // getaddrinfo cannot resolve and net.isIP() does not accept. Strip them here so
  // the policy check, DNS lookup and socket pinning all see the bare address.
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = net.isIP(hostname);
  if (isPrivateHost(hostname, family)) return { valid: false, error: PRIVATE_HOST_ERROR, statusCode: 403 };
  return { valid: true, url: url.toString(), hostname, family };
}

// `options.signal` is the caller's shared deadline. When it fires, the DNS
// wait is abandoned immediately (the signal's reason is thrown) instead of
// lingering until the 2 s DNS timeout, and no result is returned for the caller
// to act on after the deadline.
export async function resolveAndValidateRemoteUrl(value, options = {}) {
  const { signal } = options;
  const validation = validateRemoteUrl(value);
  if (!validation.valid) return validation;

  signal?.throwIfAborted();

  const { hostname, family } = validation;

  // An IP literal needs no DNS: validateRemoteUrl() already judged it with the
  // same address policy, so pin it directly instead of racing a lookup, a
  // timer and an abort listener for an answer that is the literal itself.
  if (family) {
    return { valid: true, url: validation.url, addresses: [{ address: hostname, family }] };
  }

  let records;
  let timer;
  let onAbort;
  try {
    const racers = [
      // `order: "verbatim"` replaces the deprecated `verbatim: true` option.
      dns.lookup(hostname, { all: true, order: "verbatim" }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS_TIMEOUT")), DNS_LOOKUP_TIMEOUT_MS);
      }),
    ];
    if (signal) {
      racers.push(new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    records = await Promise.race(racers);
  } catch {
    if (signal?.aborted) throw signal.reason;
    return { valid: false, error: DNS_RESOLUTION_ERROR, statusCode: 502 };
  } finally {
    // Don't leave a dangling timer/listener per request once the lookup settled.
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }

  // A lookup that finished in the same tick as the deadline must not be acted on.
  signal?.throwIfAborted();

  // No answer means the name did not resolve (502), which is not the same as
  // an answer that is private (403).
  if (!Array.isArray(records) || records.length === 0) {
    return { valid: false, error: DNS_RESOLUTION_ERROR, statusCode: 502 };
  }
  if (records.some((record) => isPrivateAddress(record.address, record.family))) {
    return { valid: false, error: PRIVATE_HOST_ERROR, statusCode: 403 };
  }

  // Callers should pin the actual socket to these exact addresses (see
  // createPinnedLookup below) instead of letting the HTTP client re-resolve
  // the hostname at connect time. Otherwise a low-TTL DNS answer can rebind to a
  // private address in the gap between this check and the connection
  // (TOCTOU DNS rebinding) even though this lookup was clean.
  return {
    valid: true,
    url: validation.url,
    addresses: records.map(({ address, family }) => ({ address, family })),
  };
}

// Builds a Node-style `lookup(hostname, options, callback)` function that
// always answers with the given pre-validated addresses, regardless of what
// a live DNS query would return. Pass it as the `lookup` option of
// http/https.request (see requestPinned in functions/index.js) to pin a
// request to addresses that have already been checked by
// resolveAndValidateRemoteUrl.
export function createPinnedLookup(records) {
  // The hostname argument is positional and unused: every lookup answers with the pinned addresses.
  return function pinnedLookup(_hostname, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = undefined;
    }

    const opts = options && typeof options === "object" ? options : {};
    const rawFamily = typeof options === "number" ? options : opts.family;
    const wantedFamily = rawFamily === "IPv4" ? 4 : rawFamily === "IPv6" ? 6 : (rawFamily || 0);
    const matches = wantedFamily
      ? records.filter((record) => record.family === wantedFamily)
      : records;

    if (matches.length === 0) {
      const error = new Error(`No address is available for family ${wantedFamily}.`);
      error.code = "EAI_ADDRFAMILY";
      callback(error);
      return;
    }

    if (opts.all) {
      callback(null, matches.map(({ address, family }) => ({ address, family })));
      return;
    }

    const [match] = matches;
    callback(null, match.address, match.family);
  };
}
