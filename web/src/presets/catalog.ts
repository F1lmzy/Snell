/** Bundled, content-hashed preset catalog. JSON is inlined by Vite; LUTs are hashed asset URLs. */
import camerasJson from '../../../presets/cameras.json';
import stocksJson from '../../../presets/stocks.json';
import recipesJson from '../../../presets/recipes.json';
import lensesJson from '../../../presets/lenses.json';
import type { CameraProfile, Catalog, LensProfile, Recipe, StockProfile } from './types';

const lutUrls = import.meta.glob('../../../presets/luts/*.bin', {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export const catalog: Catalog = {
  cameras: camerasJson.cameras as CameraProfile[],
  stocks: stocksJson.stocks as StockProfile[],
  recipes: recipesJson.recipes as Recipe[],
  lenses: lensesJson.lenses as LensProfile[],
};

export function lutUrl(stock: StockProfile): string | null {
  if (!stock.lut) return null;
  const url = lutUrls[`../../../presets/${stock.lut.file}`];
  if (!url) throw new Error(`Missing LUT asset ${stock.lut.file}`);
  return url;
}

export const findCamera = (id: string | null) => catalog.cameras.find((c) => c.id === id) ?? null;
export const findStock = (id: string | null) => catalog.stocks.find((s) => s.id === id) ?? null;
export const findRecipe = (id: string | null) => catalog.recipes.find((r) => r.id === id) ?? null;
export const findLens = (id: string | null) => catalog.lenses.find((l) => l.id === id) ?? null;
