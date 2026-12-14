import {
  Environment,
  parseBooleanQueryParam,
  parseEnvironment,
} from "../_shared/utils.ts";
import type { CatalogParams } from "./catalog.ts";

// Reads the `page` query parameter: a whole number from 1 up, or undefined
// when the value is anything else.
export function parsePageParam(value: string): number | undefined {
  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return undefined;
  }
  const page = Number(text);
  return Number.isSafeInteger(page) && page >= 1 ? page : undefined;
}

// Reads the catalog's parameters from a request's query string, each as its
// own type. Returns an error message (for a 400) when a value is not one the
// catalog accepts.
export function readCatalogParams(
  query: URLSearchParams
): { params: CatalogParams } | { error: string } {
  const text = (name: string) => query.get(name) ?? undefined;
  const params: CatalogParams = {
    lang: text("lang"),
    tag: text("tag"),
    key: text("key"),
    // replaced by the api account's referrer tag when there is a key
    ref: text("ref"),
    organizeby: text("organizeby"),
    // "false", "0", "no" and "" turn these off; any other value turns them on
    epub: parseBooleanQueryParam(query.get("epub")),
    minimalnavlinks: parseBooleanQueryParam(query.get("minimalnavlinks")),
  };

  // An empty src means the default, as an absent one does.
  const src = query.get("src")?.toLowerCase();
  if (src) {
    params.src = parseEnvironment(src);
    if (!params.src) {
      return {
        error: `src must be one of ${Object.values(Environment).join(", ")}`,
      };
    }
  }

  const page = query.get("page");
  if (page !== null) {
    params.page = parsePageParam(page);
    if (params.page === undefined) {
      return {
        error: "page must be a whole number from 1 up (the first page is 1)",
      };
    }
  }
  return { params };
}
