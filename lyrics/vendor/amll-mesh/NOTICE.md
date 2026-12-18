# Mesh Gradient Renderer

AMLL by SteveXMH and the Apple Music-like Lyrics contributors. The files in src/ are derived from packages/core at the exact upstream revision [86970f78ee5fd1bcaa01e9aad45b0f9cd963746c](https://github.com/amll-dev/applemusic-like-lyrics/tree/86970f78ee5fd1bcaa01e9aad45b0f9cd963746c/packages/core/src/bg-render/mesh-renderer). The [license at that revision](https://github.com/amll-dev/applemusic-like-lyrics/blob/86970f78ee5fd1bcaa01e9aad45b0f9cd963746c/LICENSE) is GPLv3, included verbatim in LICENSE. This is not the present-day AGPL branch.

Project changes in mesh-renderer/index.ts: consume only a confirmed decoded still; cap retained layers; do not recompute fixed control points per frame; apply the speed setting to elapsed visible time; fade with a bounded curve; pause on concealment; release the WebGL programs, buffers, textures and context. GLSL files are original source and loaded as text. gl-matrix 4.0.0-beta.2 is MIT licensed; see ../../licenses/gl-matrix-4.0.0-beta.2.txt.

This public renderer uses the GPL revision’s real bicubic mesh with original control-point presets and two-pass dither shaders. R19's later randomized control points, modified shader and pixel cache are not included or represented as pixel-identical. Its UI's fluid, mesh and new-fluid variants all selected the same renderer in R19 and retain that alias behavior here.
