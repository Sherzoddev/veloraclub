# Промо-ролик клуба (1080×1920, русский и узбекский)

Ролик собирается кадр за кадром из `web/index.html` (`?l=ru|uz`).

1. `script.py` — текст по сценам; `слово_как_читать|как показать`.
2. `build_audio.py ru|uz` — голос (piper) и время каждого слова → `web/t_*.json`.
   Свой голос: заменить `voice_uz.wav` и пересчитать время слов.
3. `render.js` / `rall.sh` — кадры, `fin.sh ru|uz` — музыка, звуки, -14 LUFS, mp4.

Не в репозитории (он публичный): фото и видео клуба, фото ведущей
(`web/lady/*.webp` делает `key.py` из ролика на зелёном фоне), модели голосов
(github.com/k2-fsa/sherpa-onnx, `vits-piper-ru_RU-irina-medium`,
`vits-piper-kk_KZ-issai-high`), шрифты Manrope и Unbounded.
