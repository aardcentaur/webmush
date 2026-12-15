// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/hashes.mjs -- utils.md5 and utils.sha256, called from Lua as a
// script calls them, and utils.tohex of the result as MUSHclient's mapper
// module uses it.
//
// Expected digests: RFC 1321's seven test strings and FIPS 180's three
// SHA-256 test messages are the standards' published values; every other
// digest is the output of this machine's `md5 -q` and `shasum -a 256` for the
// same bytes. Inputs of 0, 1, 55, 56, 57, 63, 64, 65, 119, 120 and 1,000 bytes
// sit on each side of the 56- and 64-byte padding boundaries; their byte i is
// (i * 37) % 256, so each starts with a NUL and has bytes above 127.
import { Instance, pass } from './lib.mjs';

// [Lua expression giving the input, MD5, SHA-256]
const RFC1321 = [
  ['""', 'd41d8cd98f00b204e9800998ecf8427e', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['"a"', '0cc175b9c0f1b6a831c399e269772661', 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb'],
  ['"abc"', '900150983cd24fb0d6963f7d28e17f72', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['"message digest"', 'f96b697d7cb7938d525a2f31aaf161d0', 'f7846f55cf23e14eebeab5b4e1550cad5b509e3348fbc4efa3a1413d393cb650'],
  ['"abcdefghijklmnopqrstuvwxyz"', 'c3fcd3d76192e4007dfb496cca67e13b', '71c480df93d6ae2f1efad1447c66c9525e316218cf51fc8d9ed832f2daf18b73'],
  ['"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"', 'd174ab98d277d9f5a5611c2c9f419d9f',
    'db4bfcbd4da0cd85a60c3c37d3fbd8805c77f15fc6b1fdfe614ee0a7c8fdb4c0'],
  ['string.rep("1234567890", 8)', '57edf4a22be3c955ac49da2e2107b67a', 'f371bc4a311f2b009eef952dd83ca80e2b60026c8e935592d0f9c308453c813e'],
];
const FIPS180 = [
  ['"abc"', '900150983cd24fb0d6963f7d28e17f72', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"', '8215ef0796a20bcaaae116d3876c664a',
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
  ['string.rep("a", 1000000)', '7707d6ae4e027c70eea2a935c2296f21', 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
];
// [length, MD5, SHA-256] of the bytes (i * 37) % 256, i = 0 .. length - 1
const LENGTHS = [
  [0, 'd41d8cd98f00b204e9800998ecf8427e', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  [1, '93b885adfe0da089cdf634904fd59f71', '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d'],
  [55, 'a7555f1cbcea377c660265d60f0b43e9', '3b453d648ef01a1ddbc30ef4cee00724bb53fe40b38a08c04cfd6009235c09bf'],
  [56, '6cd86ae039432adef6f4ae4574191b79', 'a5f1426b20451b15d1c92aef1b27b36b038d13a77874409d73889c02fa1ca778'],
  [57, '4300473ac3e2441f3df0a56433c82816', 'd5052dbc708201bdd59ff9892349c602ac19a97edf1f857fecaa87542c332187'],
  [63, '2f261e323d8e3c22a7c32f8797559d0b', 'b728e1a944ecf6d47629afefa1656cbe11fd7bf23145fcba144af99ea5ec14f5'],
  [64, 'e9621717bb98894e3cf92ee5e5b66c19', '17ff3615c8f2285b470ee569e15b37503eae49e36882b63ccc1aceb055d7f082'],
  [65, '199bc7fa1758e209ca0c0e280d7135b7', 'f747a3be9b4a85941804d77e333783b22f194e6252b37570fd51bc2bc7886a57'],
  [119, '4170c3ce17b9ec1a08da46eb489604a8', '82de88568c056a67ab49f9f8408249a8ff036b4294485b27d1f5d5de43d90759'],
  [120, '17edf2a9daa9f76c488a54122bd75bee', 'e207dc7fa98501df87f645ccd4d9864be6d3f8f96417ff84e54eb1fa40452b98'],
  [1000, '5f614daf89bd7f88ef621ddd347c6852', '1f2bc6c47f89c05cbac0118a6ec2622527acf1b75ce2020d176f49cf0ce201cc'],
];
// NULs and bytes above 127 in other places (this machine's md5 and shasum)
const BYTES = [
  ['every byte value 0 to 255', 'pattern256()', 'e2c865db4162bed963bfaa9ef6ac18f0',
    '40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880'],
  ['NULs inside, 0xFF, 0x80, 0x7F', '"a\\0b\\0\\0c\\255\\128\\127"', '13a3fe33d820f2050e3957f5df438389',
    'e55b6b963ff0a11f9f7a2e92fdbd440450907fc87613109e3c5b3bf514331f01'],
];

const PRELUDE = `
local function pattern(n)
  local t = {}
  for i = 0, n - 1 do t[#t + 1] = string.char((i * 37) % 256) end
  return table.concat(t)
end
local function pattern256()
  local t = {}
  for i = 0, 255 do t[#t + 1] = string.char(i) end
  return table.concat(t)
end
local results = {}
local function check(input, md5, sha256)
  local m, s = utils.md5(input), utils.sha256(input)
  local got_m, got_s = utils.tohex(m), utils.tohex(s)
  local ok = #m == 16 and #s == 32 and got_m == md5:upper() and got_s == sha256:upper()
  results[#results + 1] = (ok and "ok " or "BAD ") .. #input .. " " .. got_m .. " " .. got_s
end
`;

function chunk(cases) {
  return PRELUDE + cases.map(([input, md5, sha]) => `check(${input}, "${md5}", "${sha}")`).join('\n') +
    '\nprint(table.concat(results, "\\n"))';
}

async function runCases(id, what, cases) {
  const inst = await Instance.create();
  const L = inst.newState();
  const r = inst.run(L, chunk(cases), '=' + id);
  inst.close(L);
  const lines = r.out.trim().split('\n');
  const bad = lines.filter((l) => !l.startsWith('ok '));
  const ok = r.ok && lines.length === cases.length && bad.length === 0;
  return pass(id, ok, ok ? `${cases.length} of ${cases.length} inputs: ${what}` : `${bad.length} wrong`,
    r.ok ? bad.join('\n') : r.error);
}

export async function run() {
  const rows = [];
  rows.push(await runCases('hashes.rfc1321', 'RFC 1321 test suite, MD5 and SHA-256', RFC1321));
  rows.push(await runCases('hashes.fips180', 'FIPS 180 SHA-256 test messages ("abc", 448 bits, one million "a")', FIPS180));
  rows.push(await runCases('hashes.lengths', 'lengths 0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 1000',
    LENGTHS.map(([n, m, s]) => [`pattern(${n})`, m, s])));
  rows.push(await runCases('hashes.bytes', BYTES.map((b) => b[0]).join('; '), BYTES.map(([, i, m, s]) => [i, m, s])));
  {
    // as a script calls them: a number is hashed as its text; no argument is
    // the stock argument error; the raw digest is bytes, not hex
    const inst = await Instance.create();
    const L = inst.newState();
    const r = inst.run(L, `
assert(utils.tohex(utils.md5(123)) == utils.tohex(utils.md5("123")))
local ok, e = pcall(function () return utils.md5() end)
assert(not ok and e:find("bad argument #1 to 'md5' %(string expected, got no value%)"), e)
ok, e = pcall(function () return utils.sha256() end)
assert(not ok and e:find("bad argument #1 to 'sha256' %(string expected, got no value%)"), e)
assert(utils.md5("abc"):byte(1) == 0x90 and utils.sha256("abc"):byte(32) == 0xad)
`, '=hashes');
    inst.close(L);
    rows.push(pass('hashes.calls', r.ok, r.ok ? 'number argument, missing argument, raw digest bytes' : '', r.error));
  }
  return rows;
}
