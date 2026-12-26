<p align="center">
  <img src="assets/logo.png" alt="Infinite Audio Labs Logo" width="180" />
</p>

<h1 align="center">Infinite Audio Labs</h1>

<p align="center">
  <strong>Studio-Grade Browser Audio Processing &mdash; 3D Spatial Reverb, Velvet Sub-Bass, Adaptive HF Smoothness &amp; Lossless WAV Export</strong>
  <br />
  <sub>Engineered &amp; Owned by <strong>Narwal Software Solutions</strong></sub>
  <br /><br />
  <a href="https://narwal-software-solutions.github.io/Infinite-Audio-Labs/" target="_blank" rel="noopener noreferrer">
    <img src="https://img.shields.io/badge/Live%20Preview-Open%20Infinite%20Audio%20Labs-2563EB?style=for-the-badge" alt="Live Preview - Infinite Audio Labs" />
  </a>
  <a href="https://play.google.com/store/apps/details?id=com.infinite_audio_labs" target="_blank" rel="noopener noreferrer">
    <img src="https://img.shields.io/badge/Google%20Play-Download%20Pro%20App-0F172A?style=for-the-badge" alt="Get Infinite Audio Labs on Google Play" />
  </a>
  <a href="https://narwal-software-solutions.github.io/Privacy-Policies/privacy-policy-Infinite-Audio-Labs.html" target="_blank" rel="noopener noreferrer">
    <img src="https://img.shields.io/badge/Privacy%20Policy-Read%20Policy-1E293B?style=for-the-badge" alt="Privacy Policy - Infinite Audio Labs" />
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/AudioWorklet-Real--Time%20DSP-2563EB?style=flat-square" alt="AudioWorklet Real-Time DSP" />
  <img src="https://img.shields.io/badge/Processing-100%25%20Client--Side-0F172A?style=flat-square" alt="100% Client-Side" />
  <img src="https://img.shields.io/badge/Export-16--bit%20TPDF%20WAV-2563EB?style=flat-square" alt="16-bit TPDF WAV Export" />
  <img src="https://img.shields.io/badge/License-Free%20Use%20%7C%20No%20Redistribution-64748B?style=flat-square" alt="Proprietary Free-Use License" />
</p>

---

## Overview

**Infinite Audio Labs** is a free, client-side audio processing web studio by **Narwal Software Solutions**. Upload any song directly in your browser for instant local playback, **3D Dattorro Spatial Reverb**, **Parallel Velvet Sub-Bass**, **Adaptive High-Frequency Smoothness (HF Reducer)**, live spectrum &amp; loudness metering, and **16-bit TPDF Studio WAV Export**.

Advanced Pro tools—including **AI Vocal &amp; Beat Stem Separation**, **Split Vocal/Beat Reverb**, **Phase-Locked Speed &amp; Pitch Shifting**, **De-Clipper**, **Sub-Bass Mono Maker**, **A/B Compare**, and **24-bit WAV / 320k MP3 / Stem / LUFS Export**—are previewed in the web studio and available exclusively in the **Infinite Audio Labs** Android app on Google Play.

---

## Free Web Studio Features

- **Instant Local Playback &amp; Visualization**: Upload `MP3`, `WAV`, `FLAC`, `M4A`, `OGG`, `AAC`, or `WEBM` files directly from disk with zero server uploads, a 64-bar liquid FFT spectrum analyzer, scrubbable waveform timeline, `-5s / +5s` skip, loop toggle, and live peak / GR / BS.1770-4 short-term LUFS meters.
- **3D Dattorro Spatial Reverb (`0%`–`100%`)**: Warm stereo spatial tank with early reflections, `300 Hz` wet mud cut, `< 200 Hz` mono wet spread, and subtle sidechain ducking.
- **Parallel Velvet Sub-Bass (`0%`–`100%`)**: Cascaded `95 Hz` LPFs, `45–90 Hz` fundamental tracker with `25–45 Hz` sub-octave sine synthesis, `-24 dB` punch compression, `260 Hz` mud clearing, and `6 ms` phase-coherent main path delay alignment.
- **Adaptive High-Frequency Smoothness (`0%`–`100%`)**: Calibrated 3-band dynamic de-harshing (`3.4 kHz` presence, `6.8 kHz` sibilance, `10.5 kHz` air shelf) that tames harshness and sibilance without dulling natural sparkle.
- **Master Protection &amp; 16-bit TPDF WAV Export**: `20:1` master compressor, `2x` oversampled `5 ms` lookahead true-peak limiter (`<= -0.45 dBTP`), and offline **16-bit TPDF WAV** rendering using the exact same DSP cores.

---

## Pro Features (Android App on Google Play)

> **For more better Pro features, download the [Infinite Audio Labs Play Store app](https://play.google.com/store/apps/details?id=com.infinite_audio_labs).**

Tap any locked **PRO** feature in the web studio or download the app directly from Google Play:
- **Download**: [Infinite Audio Labs on Google Play](https://play.google.com/store/apps/details?id=com.infinite_audio_labs)
- **Includes**: AI Vocal &amp; Beat Stem Separation (`Beat Intensity` &amp; `Vocal Intensity`), Split Vocal/Beat Reverb &amp; Space Profiles (`Studio Plate`, `Concert Hall`, `Tight Room`), Phase-Locked Speed (`0.50x`–`2.00x`) &amp; Formant-Preserving Pitch (`±12 st`), Cubic Hermite De-Clipper, Auto-Loudness &amp; `< 110 Hz` Sub-Mono Maker, Loudness-Matched A/B Compare, One-Click Studio Presets, and 24-bit WAV / 320k MP3 / Stem / LUFS Mastering Export.

---

## Project Structure

```text
Infinite Audio Labs/
├── index.html              # Studio interface, Pro App modal, DSP specs & footer
├── styles.css              # Light Slate/Cobalt theme, Pro lock badges & modal styling
├── script.js               # Pure-JS DSP cores, AudioWorklets, visualizer & 16-bit WAV exporter
├── assets/
│   ├── logo.png            # Official 1024x1024 HD Infinite Audio Labs logo
│   └── org-logo.jpg        # Narwal Software Solutions organization logo
├── LICENSE                 # Proprietary Free-Use, Non-Commercial & Anti-Rebranding License
└── README.md               # Documentation & links
```

---

## Support &amp; Organization

- **Organization**: [Narwal Software Solutions](https://github.com/Narwal-Software-Solutions)
- **Repository**: [github.com/Narwal-Software-Solutions/Infinite-Audio-Labs](https://github.com/Narwal-Software-Solutions/Infinite-Audio-Labs)
- **Privacy Policy**: [Infinite Audio Labs Privacy Policy](https://narwal-software-solutions.github.io/Privacy-Policies/privacy-policy-Infinite-Audio-Labs.html)
- **Support / Feedback / Bug Reports**: [Contact.NarwalSoftware@gmail.com](mailto:Contact.NarwalSoftware@gmail.com)
