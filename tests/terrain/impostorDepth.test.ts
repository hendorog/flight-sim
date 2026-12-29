import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createImpostorMaterial } from '../../src/world/terrain/vegetation/treeMaterials';

/** The chunk includes of a shader written out, as three's program does. */
const expand = (s: string): string =>
  s.replace(/^[ \t]*#include +<([\w\d./]+)>/gm, (_, name: string) => expand((THREE.ShaderChunk as Record<string, string>)[name]));

describe('tree impostor depth', () => {
  // Browsers without EXT_clip_control fall back to the logarithmic depth buffer: a second declaration there fails the
  // program, and every distant tree disappears.
  it('declares the logarithmic depth uniform once', () => {
    const mat = createImpostorMaterial(new THREE.Texture(), new THREE.Texture(), {} as Parameters<typeof createImpostorMaterial>[2]);
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader };
    const renderer = { getContext: () => ({ getExtension: () => null }) };
    mat.onBeforeCompile(shader as never, renderer as never);
    const text = expand(shader.fragmentShader);
    expect(text.match(/uniform float logDepthBufFC;/g)).toHaveLength(1);
    expect(text.indexOf('uniform float logDepthBufFC;')).toBeLessThan(text.indexOf('* logDepthBufFC'));
  });
});
