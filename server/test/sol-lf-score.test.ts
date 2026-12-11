import { test } from 'node:test';
import { verify } from '../../deploy/sol-lf-consumers/verify.mjs';

test('Sol subtotals remain visible without qualifying as low float; legacy Sol/EVM scores are unchanged', () =>
  verify((name: string) => import(`../src/${name}.js`)));
