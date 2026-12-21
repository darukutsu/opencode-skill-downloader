// Minimal tar builder for tests. Produces 512-byte ustar-style headers,
// which is all parseTar() needs (it ignores checksums).

function header(name, size, typeFlag = 0x30) {
  const h = Buffer.alloc(512);
  h.write(name, 0, "ascii");
  h.write("000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("000644\0", 148, "ascii");
  h[156] = typeFlag;
  h.write("ustar\0", 257, "ascii");
  return h;
}

function padded(data) {
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([data, pad]);
}

/** One regular-file entry. Names >100 bytes use a GNU long-name ('L') entry. */
function fileEntry(name, content) {
  const data = Buffer.from(content, "utf-8");
  if (Buffer.byteLength(name) > 100) {
    const longName = Buffer.from(name + "\0", "utf-8");
    return Buffer.concat([
      padded(Buffer.concat([header("././@LongLink", longName.length, 0x4c), longName])),
      padded(Buffer.concat([header(name.slice(0, 100), data.length), data])),
    ]);
  }
  return padded(Buffer.concat([header(name, data.length), data]));
}

/**
 * Build a tar archive from { "path/in/repo": "content" }.
 * `prefix` is the top-level directory GitHub adds (e.g. "repo-main/").
 */
export function buildTar(files, prefix = "") {
  const entries = Object.entries(files).map(([name, content]) =>
    fileEntry(prefix ? `${prefix}${name}` : name, content),
  );
  return Buffer.concat([...entries, Buffer.alloc(1024)]); // two zero blocks = end
}
