import { workerOnly } from "../_shared/workerOnly.ts";
import { handleOpdsRequest } from "./handler.ts";

// Generates an OPDS 1.2 catalog (XML) of Bloom Library books.
// See https://specs.opds.io/opds-1.2.html for the OPDS catalog standard.
// See https://validator.w3.org/feed/docs/atom.html for the basic (default) tags
// See https://www.dublincore.org/specifications/dublin-core/dcmi-terms/ for the Dublin Core
//     (dcterms) tags
// Example use: https://api.bloomlibrary.org/v1/opds?key=you@example.com:yourAccountId&lang=fr
Deno.serve(workerOnly(handleOpdsRequest));
