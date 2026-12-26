import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { brandName, branded } from '../../docs/tutorial/shared/helpers/brand.ts';

interface BrandGlobal {
  __TENDRIL__?: {
    brand: { name: string; page: string };
  };
}

const host = globalThis as unknown as BrandGlobal;
afterEach(() => { delete host.__TENDRIL__; });

test("kit text is Tendriller's until the host names itself", () => {
  assert.equal(brandName(), 'Tendriller');
  assert.equal(branded('Fork this Tendril to my Tendriller'), 'Fork this Tendril to my Tendriller');
  host.__TENDRIL__ = { brand: { name: 'Namlu', page: 'Dub' } };
  assert.equal(brandName(), 'Namlu');
  assert.equal(branded('Your Tendrils on Tendriller’s servers: run tendril page new, see .tendriller/'), 'Your Dubs on Namlu’s servers: run tendril page new, see .tendriller/');
});
