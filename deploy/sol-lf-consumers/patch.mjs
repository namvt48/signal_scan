// Build-only: apply LF-specific edits to the running image's sources, never a checkout.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const hashes = {
  'db.ts': ['d2592c8b1b19f57ebdd4e5de0a11cedb63a1ad8dddbdf42a2e49378184d0e5cd', '1b6ab3e145302c9d035376e96f322ed0a832fbb3661d82514ef669c6f853b349'],
  'signals.ts': ['992663f5931d36efd0449db6fe7ab4ad51c31217b43f6849ea828dce4206142a', '7eba624d03cfbd4ae33e29dacde4d111b67329c838694bf3f652e089287c7c7f'],
  'public-api-contract.ts': ['f8ccf0fc0a6d5e9f703fb2394e13a8be6050201e2b17fe1b1e9f7f6d3965413a'],
  'public-export.ts': ['57c9ba13bd7e5e7e529a55086481a7b1ebeabe472c7f40dbf1adb16a48909c9a'],
  'periodic-scan.ts': ['e7e2438774b668ac7f25aa028d4d37709c8c7dfde894e2ecf8d6c81cf4e07ef5'],
};
function patch(file, edits) {
  const path = 'src/' + file;
  let text = readFileSync(path, 'utf8');
  assert(hashes[file].includes(createHash('sha256').update(text).digest('hex')), `unreviewed ${file}`);
  for (const [from, to] of edits) {
    assert(text.indexOf(from) >= 0 && text.indexOf(from) === text.lastIndexOf(from), `nonunique anchor in ${file}: ${from}`);
    text = text.replace(from, () => to);
  }
  writeFileSync(path, text);
}
patch('db.ts', [['  genesis_bal: number | null;\n  /** Epoch ms', '  genesis_bal: number | null;\n  sol_lf_json?: string | null;\n  /** Epoch ms']]);
patch('signals.ts', [
  ['export interface NansenSetup {', "export interface NansenSetup {\n  lfDetails?: { status: 'verified_subtotal'; totalUnits: string; coverage: string; cutoffExclusiveUTCSeconds: number };"],
  ['  const lfPass = lf !== undefined && lf >= th.lfMin && lf <= th.lfMax;', "  const measuredLf = lf !== undefined && (st?.chain !== 'sol' || st.sol_lf_json == null);\n  const lfPass = measuredLf && lf >= th.lfMin && lf <= th.lfMax;"],
  ['    st.genesis_bal != null;', '    measuredLf;'],
  ['        ...(ns.lf !== undefined && (allFactors || ns.lfPass) ? { lf: ns.lf } : {}),',
    // Preserve the deployed legacy normal/allFactors display; unconditionally display new subtotals.
    "        ...(ns.lf !== undefined && c.chain === 'sol' && st?.sol_lf_json\n          ? { lf: ns.lf, lfDetails: JSON.parse(st.sol_lf_json) as NansenSetup['lfDetails'] }\n          : ns.lf !== undefined && (allFactors || ns.lfPass) ? { lf: ns.lf } : {}),"],
]);
patch('periodic-scan.ts', [['      lowFloat !== undefined &&', '      signal.nansen.lfDetails === undefined &&\n      lowFloat !== undefined &&']]);
patch('public-api-contract.ts', [['    lf: number | null;', "    lf: number | null;\n    lfDetails?: import('./signals.js').NansenSetup['lfDetails'];"]]);
patch('public-export.ts', [['      lf: signal.nansen.lf ?? null,', '      lf: signal.nansen.lf ?? null,\n      ...(signal.nansen.lfDetails ? { lfDetails: signal.nansen.lfDetails } : {}),']]);
