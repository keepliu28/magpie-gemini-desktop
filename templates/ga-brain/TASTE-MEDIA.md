# Audio & 2D Motion Media Recipes (`TASTE-MEDIA.md`)

> Customize your preferred BGM genres, voiceover tone, and 2D motion export specs. GA reads this automatically when `profile="media"` is used.

## 1. Background Music (`music_gen:generate_music` · Lyria 3.5)
- **Voiceover / Tech Tutorial BGM**: `warm analog lo-fi beat with subtle electric piano, clean acoustic pluck, 92 BPM, instrumental, spacious midrange for narration` (`is_instrumental=true`).
- **Short Intro Sting (3–8s)**: `punchy indie guitar riff with crisp snare hit, bright studio mix, instrumental`.
- Trim with `ffmpeg`, apply `0.5s` fade-in/out, and save as `.mp3` or `.wav`.

## 2. Voiceover (`text_to_speech:generate_speech`)
- Great for prototype narration, bilingual tracks, or dual-host podcast drafts (24kHz WAV / MP3).

## 3. 2D Motion Videos
- Note: Gemini App Task mode does not currently expose a native Veo video model. For motion assets, combine `image_gen` stills + `music_gen` BGM + `ffmpeg`/Python Ken Burns & overlay animations to export 1080p MP4, or report `状态: partial` if photorealistic generative video is strictly required.
