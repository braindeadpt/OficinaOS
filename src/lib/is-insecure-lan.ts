interface LocationLike {
  hostname: string;
  protocol: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isInsecureLanHttp(location?: LocationLike): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const current = location ?? window.location;
  return (
    current.protocol === "http:" && !LOOPBACK_HOSTNAMES.has(current.hostname)
  );
}
