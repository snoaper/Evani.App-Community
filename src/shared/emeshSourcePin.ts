// E.Mesh's own files as this Evani.App downloads them (the Evani Bible's TOOL-47): the one version Install may download, GitHub's
// archive of `commit` on E.Mesh's own repository, checked file for file against `tree` before anything from it is written or
// run (src/main/emeshFetchCore.ts checkAgainstPin). Nothing at run time changes it: no setting, page, project file or agent.
//
// Written only by scripts/emesh-tab-vendor.mjs --pin-source, which proved, without trusting the owner's checkout's own git
// state, that `commit` is on GitHub's main of E.Mesh (at `githubMain` then) and on the owner's own main, and that GitHub's
// archive of it is exactly git's own archive of that commit. Its verify() (tests and packaging) proves it again against GitHub
// itself before a build ships it, and ships it only with a record of its security review ending SAFE
// (docs/emesh-reviews/<commit>.md). r1: the E.Mesh commit whose setup checks every file it downloads (pinned versions and
// SHA-256 hashes), on main at or before `commit`: the pinner's own statement, checked by that review (docs/emesh-download.md).
//
// tree: the SHA-256 of E.Mesh's files as Install reads them out of the archive (src/main/emeshFetchCore.ts treeHashOf).
// Do not edit by hand. Pure: no Electron, no Node.

export const EMESH_SOURCE_REPO = 'https://github.com/snoaper/EVANI.Mesh'

export const EMESH_SOURCE_PIN = Object.freeze({
  commit: 'a79bf845675b96cb43ab3bbd608b02a0d59f647a',
  tree: '707690ddf9a94ca79726c3d172343aa13589205de235ee13e15607f952300e73',
  files: 248,
  bytes: 6498328,
  archiveBytes: 3590838,
  githubMain: 'a79bf845675b96cb43ab3bbd608b02a0d59f647a',
  pinnedAt: '2026-12-11T09:19:31Z',
  r1: '30929934d7a4654c8225683c6f5897d78240f760',
  weights: '6796cb280c866b8a49ba62d9c1cb5474f7d08c69e4c96269867f4e0246257cfc',
  weightsBytes: 17126158748
})

// weights: the SHA-256 of E.Mesh's own list of its model files at `commit` (backend/emesh/weights_manifest.json), written only
// when that list is whole and covers every model source E.Mesh's pins.py downloads (src/shared/emeshWeights.ts); '' when not,
// and then no model file is taken up from the E.Mesh copy already on the PC. EMESH_WEIGHTS_PIN: that list's files, [path inside
// the weights folder, size, SHA-256] (src/main/emeshWeightsCore.ts checks a donor against it before naming it to E.Mesh).
export const EMESH_WEIGHTS_PIN: readonly (readonly [string, number, string])[] = Object.freeze([
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/shape_dec_next_dc_f16c32_fp16.json', 678, '5f1b856dffce79466fb18f5f0eefc08f08c673b24b3c05b20359c0b6d318a209'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/shape_dec_next_dc_f16c32_fp16.safetensors', 948490494, 'e3b718d3e43e4f8780e9a24ac6fff231811a67e3b058e336e10fe654c911d581'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_img2shape_dit_1_3B_1024_bf16.json', 458, '7ebd6d367393f52fee9e92c2b3d727a9026a338549c6a6fa84c7ea122140ffdd'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_img2shape_dit_1_3B_1024_bf16.safetensors', 2584574424, '07cd0596f634c5adc1890023d16023afc5eed02fb84b22bb23aff5bf0030fbbd'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_img2shape_dit_1_3B_512_bf16.json', 458, 'ddbd7a1d34ce9a8e7af2f6ef9ae686d9ab49f69e62dacb98d8409b511cdbd5e2'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_img2shape_dit_1_3B_512_bf16.safetensors', 2584574424, 'ec5e0917ef9b7e25ad51dffc7d19687a42019871f94239f2fa7f86264c55b70f'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_imgshape2tex_dit_1_3B_1024_bf16.json', 458, '31f4fdad9974930e5e9324ac9dfb6ef7de6b30cea51854ba515ef827a8d353b2'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_imgshape2tex_dit_1_3B_1024_bf16.safetensors', 2584672728, '580401269059a339b8318ab9ced459a13ba63391721c83a6c383198c29e77686'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_imgshape2tex_dit_1_3B_512_bf16.json', 458, '3093796257a62f838d2e5578ac4580ca3b7d88d10b87d348065d3fdfcc4c2077'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/slat_flow_imgshape2tex_dit_1_3B_512_bf16.safetensors', 2584672728, '8371aa1c5d13be79dcd5ddfd2cf3835e902e204dc34427169a1c702828e1a94d'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/ss_flow_img_dit_1_3B_64_bf16.json', 467, '6cdfb636854f60ffcadd8c49244169cd449f34c5ccdb55b5ff7c04678f9c399e'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/ss_flow_img_dit_1_3B_64_bf16.safetensors', 2584426920, 'ca01377c485bec418076d38ee80166d32dc776d744f2553b835cba1e97a7abf6'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/tex_dec_next_dc_f16c32_fp16.json', 705, '22074e4ab5b28e2b72d33a3fe61bf416134b89e12d0fc5c729f37da75da0c4d1'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/ckpts/tex_dec_next_dc_f16c32_fp16.safetensors', 948458812, '97ea69addea2ecd9312910f5f548234665eef51c088386180b7cd5b258645e3c'],
  ['hf/hub/models--microsoft--TRELLIS.2-4B/snapshots/af44b45f2e35a493886929c6d786e563ec68364d/pipeline.json', 4186, '222c359ab1ed9bc6735a640a34f95d47f8681b9bc4aaa101bfb80274676253c6'],
  ['hf/hub/models--microsoft--TRELLIS-image-large/snapshots/25e0d31ffbebe4b5a97464dd851910efc3002d96/ckpts/ss_dec_conv3d_16l8_fp16.json', 245, '646781293f1cda74720de85d1cef50a957fb4aebd9a4bd014e454e32f2330ac5'],
  ['hf/hub/models--microsoft--TRELLIS-image-large/snapshots/25e0d31ffbebe4b5a97464dd851910efc3002d96/ckpts/ss_dec_conv3d_16l8_fp16.safetensors', 147591972, '1c76d4a40519aa2d711cc263a8404105231ac26db31d946bed48b84fee79009a'],
  ['MODELS/dinov3/LICENSE.md', 7503, '25d122eb8f5b880fd23c736fb6ea8018ee45c12237e00b8a86d14c653904999e'],
  ['MODELS/dinov3/README.md', 14520, '5395522a8a611d0578b6036f47e60445381ee4b2c7508f0e93d9e4c1e876fa63'],
  ['MODELS/dinov3/config.json', 745, '135ecd23e34a70b6fbed8b083fdecb319b7e3a54e3d849258bbe4ddcf1783bb5'],
  ['MODELS/dinov3/gitattributes', 1519, '11ad7efa24975ee4b0c3c3a38ed18737f0658a5f75a0a96787b576a78a023361'],
  ['MODELS/dinov3/model.safetensors', 1212559808, 'dcb2e45127cccbf1601e5f42fef165eea275c8e5213197e8dcf3f48822718179'],
  ['MODELS/dinov3/preprocessor_config.json', 585, '960c41d1f3a7778b936365769a2d90550b318a6c0a53a0296957adacfe5e0dd7'],
  ['MODELS/RMBG-2.0/BiRefNet_config.py', 391, 'f9478b17d938fc1bb386837822d7868f4db5b0678de3995dd96bb337d7eea82c'],
  ['MODELS/RMBG-2.0/LICENSE.txt', 152, 'c2b44d8dadede9c528a3eb312edc29c1465aa5c2d38cd389f1f4241b62e44762'],
  ['MODELS/RMBG-2.0/README.md', 8712, '3ba23f4bc3de945afaab05255093d17ed2a8e08ba2274394032335f32539f370'],
  ['MODELS/RMBG-2.0/birefnet.py', 93729, '3aa62be6e87884520c7c74bde5a10fcbbc8d6da4b464af416279deea0e40390d'],
  ['MODELS/RMBG-2.0/collage5.png', 4515604, 'f9f802564aa1e3a7c90762c7e65b77007f081cb179cdd9b42607bad3b1fdaf16'],
  ['MODELS/RMBG-2.0/config.json', 424, '77a82bab37d78a2be309161342c04e93a447bd7b8c5b2449a70824de0333b317'],
  ['MODELS/RMBG-2.0/diagram1.png', 21269, '74afae5fa37eeb45758d26c96293d02fc6a5be353b57d3a00c2b352f28ca22b6'],
  ['MODELS/RMBG-2.0/model.safetensors', 884878856, '566ed80c3d95f87ada6864d4cbe2290a1c5eb1c7bb0b123e984f60f76b02c3a7'],
  ['MODELS/RMBG-2.0/preprocessor_config.json', 413, '8b1011d3f9341cc70dde093fbf4aabf089a3c7a900d2b1208107c7b806aa9a80'],
  ['MODELS/RMBG-2.0/t4.png', 2159885, '43a9453f567d9bff7fe4481205575bbf302499379047ee6073247315452ba8fb'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/deploy.json', 356, '42cdb5a0b67478b5650aa499a9c2ba7f852d5c168e1b482c330b57f4cc2c324e'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/detail.json', 1242, '7f91c5a2676c6b544d7d8fe3e3c740293ce1d4fae6ee27825122865f304d9095'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/end2end.onnx', 54330655, '5c0a4bf67953e6d2ac43ce15e77dc9d5d354ae18430a47d2c5963a7bc5683e3c'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/output_onnxruntime.jpg', 44059, '3e4cfcc0830faf07742c954bc5cc939afd9d7e1e6669ad8250928e26c0c68761'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/output_pytorch.jpg', 44059, '3e4cfcc0830faf07742c954bc5cc939afd9d7e1e6669ad8250928e26c0c68761'],
  ['rtmpose/20230831/rtmpose_onnx/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504/pipeline.json', 3647, '212763bd04f0f883491f32db5fbaaf75ae50c756556650468b08868fb0e0d7f0'],
] as const)
