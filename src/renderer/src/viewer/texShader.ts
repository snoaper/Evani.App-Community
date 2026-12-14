// Drawing a texture flat: the exact pixels for images, tone-mapped for
// HDR/EXR, with channel toggles (one channel on its own shows as grey) and a
// checkerboard behind transparency. Used by the texture view and thumbnails.

import { Mesh, PlaneGeometry, ShaderMaterial, SRGBColorSpace, Vector4, type Texture } from 'three'

export function flatMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: false,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      map: { value: null },
      mask: { value: new Vector4(1, 1, 1, 1) },
      hdr: { value: false },
      encode: { value: false }, // the texture is sRGB: sampling gives linear, so encode it back
      flip: { value: false },
      exposure: { value: 1 },
      checker: { value: 16 }
    },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `
      uniform sampler2D map; uniform vec4 mask; uniform bool hdr; uniform bool encode; uniform bool flip;
      uniform float exposure; uniform float checker;
      varying vec2 vUv;
      vec3 toSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
      vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
      void main() {
        vec2 uv = flip ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
        vec4 c = texture2D(map, uv);
        if (hdr) c.rgb = toSrgb(aces(c.rgb * exposure));
        else if (encode) c.rgb = toSrgb(clamp(c.rgb, 0.0, 1.0));
        float on = mask.r + mask.g + mask.b + mask.a;
        vec3 color;
        float alpha = 1.0;
        if (on == 1.0) {
          color = vec3(dot(c, mask)); // one channel: grey
        } else {
          color = c.rgb * mask.rgb;
          if (mask.a > 0.5) alpha = c.a;
        }
        vec2 cell = floor(gl_FragCoord.xy / checker);
        float check = mod(cell.x + cell.y, 2.0) < 1.0 ? 0.32 : 0.22;
        gl_FragColor = vec4(mix(vec3(check), color, alpha), 1.0);
      }`
  })
}

// Point a flat material at a texture.
export function showTexture(material: ShaderMaterial, texture: Texture, hdr: boolean): void {
  const u = material.uniforms
  u.map.value = texture
  u.hdr.value = hdr
  u.encode.value = !hdr && texture.colorSpace === SRGBColorSpace
  // Images uploaded without flipping (glTF, KTX2, EXR) have their top row at v = 0.
  u.flip.value = !texture.flipY
}

export function flatQuad(material: ShaderMaterial): Mesh {
  return new Mesh(new PlaneGeometry(1, 1), material)
}
