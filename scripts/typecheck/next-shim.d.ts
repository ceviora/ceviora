// Fixed stand-in for next-env.d.ts in tsconfig.full.json. next-env.d.ts is generated (and gitignored) by `next dev` /
// `next build` and also imports the generated route types under .next/, so including it would make the full type check
// depend on which tree it runs in (a tree with the dev server running reports more errors).
/// <reference types="next" />
/// <reference types="next/image-types/global" />
