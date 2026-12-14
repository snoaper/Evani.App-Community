# Evani.Map's grammar files

The prebuilt `.wasm` of each tree-sitter grammar Evani.Map reads code with (`src/main/evaniMapParseCore.ts`,
`docs/evani-map.md`). Copied unchanged from the grammars' own npm packages; each is MIT (its licence file is beside it,
and `THIRD_PARTY_NOTICES.md` credits them). They load in `web-tree-sitter` 0.27.2: a grammar file must match the parser's
version, so replace them together with it.

| File | From | SHA-256 |
| --- | --- | --- |
| tree-sitter-javascript.wasm | tree-sitter-javascript 0.25.0 | 5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240 |
| tree-sitter-typescript.wasm | tree-sitter-typescript 0.23.2 | 778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d |
| tree-sitter-tsx.wasm | tree-sitter-typescript 0.23.2 | 79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8 |
| tree-sitter-python.wasm | tree-sitter-python 0.25.0 | 16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47 |
| tree-sitter-rust.wasm | tree-sitter-rust 0.24.0 | f65f354215611fd94ad34134b3427eb3d58cbb745df7b6509ba722184db73d57 |
| tree-sitter-json.wasm | tree-sitter-json 0.24.8 | d2119fb98d5912719b13f9458574f8608d2d29dfbe45f6be1f860ea1fe2a2405 |
