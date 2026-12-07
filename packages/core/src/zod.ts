import english from "zod/v4/locales/en.js";
import * as z from "zod/mini";

// zod's mini API, which bayma's schemas are written with, loads no locale of
// its own: without one, every issue says only "Invalid input". English is set
// here, where every schema of bayma's is made, whatever else loads zod.
z.config(english());

export { z };
