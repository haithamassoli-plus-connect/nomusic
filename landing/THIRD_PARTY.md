# Browser audio tool dependencies

The website runs its own music-removal model and uses the Musicless extension's
Spleeter model for voice preservation. Both run on ONNX Runtime. The Musicless,
Spleeter and ONNX Runtime licenses and ONNX Runtime's third-party notices are
included beside this file.

- Deezer Spleeter 2-stem (MIT), via the sherpa-onnx export pinned in
  `tools/dependencies.json`: https://github.com/deezer/spleeter
- Mediabunny 1.66.2, MPL-2.0: https://github.com/Vanilagy/mediabunny/tree/v1.66.2
- @mediabunny/mp3-encoder 1.66.2, MPL-2.0, with LAME (LGPL):
  https://github.com/Vanilagy/mediabunny/tree/v1.66.2/packages/mp3-encoder
- @mediabunny/aac-encoder 1.66.2, MPL-2.0, with FFmpeg (LGPL):
  https://github.com/Vanilagy/mediabunny/tree/v1.66.2/packages/aac-encoder

MP3 encoding uses the [LAME MP3 Encoder](https://lame.sourceforge.io/).
The encoder README files included here identify the exact upstream codec
revisions and include the commands needed to rebuild or replace their WASM.

Unmodified dependency sources and codec build instructions are available at
those links and in the versioned npm source packages. License texts for
Mediabunny, both encoder extensions, LAME and FFmpeg are included here.
Encoders are loaded only when needed after the user starts processing.
