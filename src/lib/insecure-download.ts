const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isInsecureLanDownload(
  locationLike: Pick<Location, "hostname" | "protocol"> = window.location
): boolean {
  return (
    locationLike.protocol === "http:" &&
    !LOOPBACK_HOSTNAMES.has(locationLike.hostname)
  );
}
