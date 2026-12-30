import { defineCollection } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { withheldPages } from "./config.ts";

const docs = docsLoader();

export const collections = {
  docs: defineCollection({
    loader: {
      ...docs,
      // A legal text this build does not publish is no page at all: not in the site, its search or
      // its sitemap (`astro.config.ts` puts another one at its address).
      load: async (context) => {
        await docs.load(context);
        for (const page of withheldPages) {
          for (const id of [page, `it/${page}`]) context.store.delete(id);
        }
      },
    },
    schema: docsSchema(),
  }),
};
