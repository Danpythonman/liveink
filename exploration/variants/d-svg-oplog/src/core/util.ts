/**
 * Random id. Uses crypto.getRandomValues, which (unlike crypto.randomUUID) is
 * available in insecure contexts such as plain http:// on the LAN.
 */
export function randomId(len = 12): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}
