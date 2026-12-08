/**
 * Server-only reachability check for pasted website links.
 *
 * A public link field is an SSRF surface: without checks, a signed-in user
 * could make the server fetch http://localhost:3000/api/…, a private LAN
 * address, a cloud metadata endpoint, or a public host that resolves/redirects
 * to one of those. This module is the single gate used by BOTH the live probe
 * (server action) and the authoritative save path (uploadResource), and it:
 *
 *  1. rejects non-http(s) schemes and private/internal hostnames,
 *  2. resolves DNS and rejects any private/reserved address,
 *  3. follows redirects itself (`redirect: "manual"`), re-running 1 + 2 for
 *     every hop — otherwise a public URL could 302 to 127.0.0.1.
 *
 * It must never be imported from a client component (node:dns/node:net).
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isHttpUrl, normalizeLinkInput } from "@/lib/links";

const BLOCKED_MESSAGE =
  "That link points to a private or internal address, which can't be shared.";

const MAX_REDIRECTS = 5;

/** Parse a dotted-quad IPv4 into octets, or null when it isn't one. */
function ipv4Octets(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

/** Loopback, private, link-local, CGNAT, multicast and reserved IPv4 space. */
function isPrivateIpv4(ip: string): boolean {
  const octets = ipv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // this-host, private, loopback
  if (a === 169 && b === 254) return true; // link-local (cloud metadata lives here)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 192 && (b === 0 || b === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::" || normalized === "::1") return true;

  // IPv4-mapped (::ffff:127.0.0.1) — judge the embedded IPv4.
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);

  const first = normalized.split(":")[0] ?? "";
  if (/^f[cd][0-9a-f]{2}$/.test(first)) return true; // unique local fc00::/7
  if (/^fe[89ab][0-9a-f]$/.test(first)) return true; // link-local fe80::/10
  if (/^ff[0-9a-f]{2}$/.test(first)) return true; // multicast ff00::/8
  return false;
}

function isPrivateIp(ip: string): boolean {
  const family = isIP(ip.replace(/^\[|\]$/g, ""));
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true; // not an IP — treat as unsafe rather than guess
}

/** Hostnames that never make sense for a shared public resource. */
function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  // Bare IP literal (URL keeps IPv6 brackets in hostname).
  if (isIP(host.replace(/^\[|\]$/g, ""))) return isPrivateIp(host.replace(/^\[|\]$/g, ""));

  // Single-label hosts ("intranet", "metadata") only resolve via local
  // search domains — never a public site.
  if (!host.includes(".")) return true;

  const blockedSuffixes = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain"];
  if (blockedSuffixes.some((suffix) => host.endsWith(suffix))) return true;
  return (
    host === "localhost" ||
    host === "metadata.google.internal" ||
    host === "instance-data"
  );
}

/**
 * Resolve a URL's host and return a user-facing error when it points at
 * something private/unreachable-by-design, or null when it is safe to fetch.
 */
async function privateTargetProblem(url: string): Promise<string | null> {
  if (!isHttpUrl(url)) {
    return "Paste a full link starting with http:// or https://.";
  }

  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return "That doesn't look like a valid link.";
  }

  if (isBlockedHostname(hostname)) return BLOCKED_MESSAGE;

  let addresses: { address: string }[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return "Couldn't reach that link — check the URL and try again.";
  }
  if (addresses.length === 0) {
    return "Couldn't reach that link — check the URL and try again.";
  }
  // Every answer must be public: a host with one private A record must not be
  // fetched, or the OS resolver could pick it.
  if (addresses.some(({ address }) => isPrivateIp(address))) return BLOCKED_MESSAGE;

  return null;
}

/**
 * Check that a web page link is public and resolves. Rejects only what is
 * certainly unusable: a private/internal target (SSRF guard), a dead link
 * (404/410), an unreachable host, or a redirect chain that lands on any of
 * those.
 *
 * Sites that block automated requests (401/403) are deliberately accepted:
 * many public pages do that for bots but open fine in a browser, and a
 * false rejection here would be worse than a link that fails to frame.
 */
export async function checkWebsiteLink(
  rawUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<string | null> {
  let current = normalizeLinkInput(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const problem = await privateTargetProblem(current);
    if (problem) return problem;

    let res: Response;
    try {
      res = await fetchFn(current, {
        method: "GET",
        // Follow redirects by hand so each hop is re-validated above.
        redirect: "manual",
        headers: {
          // A browser-ish UA keeps most sites from answering 403 to the probe.
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8",
          Range: "bytes=0-2047",
        },
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return "Couldn't reach that link — check the URL and try again.";
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      try {
        await res.body?.cancel();
      } catch {}
      if (!location) {
        return "That link redirects to nowhere — check the URL.";
      }
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        return "That link redirects to an invalid address.";
      }
      current = next;
      continue;
    }

    // Best-effort: drain a tiny slice so the connection can be reused/closed.
    try {
      await res.body?.cancel();
    } catch {}

    if (res.status === 404 || res.status === 410) {
      return "That link doesn't exist (404). Check the URL and try again.";
    }
    return null;
  }

  return "That link redirects too many times — check the URL.";
}
