(() => {
  'use strict';

  // =========================================================================
  // 1. SHARED PURE-JS DSP CORES (USED IN BOTH AUDIOWORKLETS & OFFLINE EXPORT)
  // =========================================================================

  // --- Shared DF2T Biquad Filter Core (Lowpass, Highpass, Peaking, Bandpass, Highshelf) ---
  const BIQUAD_DF2T_SRC = `
    class BiquadDF2T {
      constructor(type, freq, Q, gainDb, sr) {
        this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
        this.z1L = 0; this.z2L = 0;
        this.z1R = 0; this.z2R = 0;
        this.setCoeffs(type, freq, Q, gainDb, sr);
      }

      setCoeffs(type, freq, Q, gainDb, sr) {
        const clampedFreq = Math.max(5.0, Math.min(sr * 0.48, freq));
        const w0 = (2.0 * Math.PI * clampedFreq) / sr;
        const cosW = Math.cos(w0);
        const sinW = Math.sin(w0);
        const alpha = sinW / (2.0 * Math.max(0.05, Q));
        let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

        if (type === 'lowpass') {
          b0 = (1.0 - cosW) * 0.5;
          b1 = 1.0 - cosW;
          b2 = (1.0 - cosW) * 0.5;
          a0 = 1.0 + alpha;
          a1 = -2.0 * cosW;
          a2 = 1.0 - alpha;
        } else if (type === 'highpass') {
          b0 = (1.0 + cosW) * 0.5;
          b1 = -(1.0 + cosW);
          b2 = (1.0 + cosW) * 0.5;
          a0 = 1.0 + alpha;
          a1 = -2.0 * cosW;
          a2 = 1.0 - alpha;
        } else if (type === 'peaking') {
          const A = Math.pow(10.0, gainDb / 40.0);
          b0 = 1.0 + alpha * A;
          b1 = -2.0 * cosW;
          b2 = 1.0 - alpha * A;
          a0 = 1.0 + alpha / A;
          a1 = -2.0 * cosW;
          a2 = 1.0 - alpha / A;
        } else if (type === 'bandpass') {
          b0 = alpha;
          b1 = 0.0;
          b2 = -alpha;
          a0 = 1.0 + alpha;
          a1 = -2.0 * cosW;
          a2 = 1.0 - alpha;
        } else if (type === 'highshelf') {
          const A = Math.pow(10.0, gainDb / 40.0);
          const twoSqrtAAlpha = 2.0 * Math.sqrt(A) * alpha;
          b0 = A * ((A + 1.0) + (A - 1.0) * cosW + twoSqrtAAlpha);
          b1 = -2.0 * A * ((A - 1.0) + (A + 1.0) * cosW);
          b2 = A * ((A + 1.0) + (A - 1.0) * cosW - twoSqrtAAlpha);
          a0 = (A + 1.0) - (A - 1.0) * cosW + twoSqrtAAlpha;
          a1 = 2.0 * ((A - 1.0) - (A + 1.0) * cosW);
          a2 = (A + 1.0) - (A - 1.0) * cosW - twoSqrtAAlpha;
        }

        this.b0 = b0 / a0;
        this.b1 = b1 / a0;
        this.b2 = b2 / a0;
        this.a1 = a1 / a0;
        this.a2 = a2 / a0;
      }

      procL(x) {
        let y = this.b0 * x + this.z1L;
        let z1 = this.b1 * x - this.a1 * y + this.z2L;
        let z2 = this.b2 * x - this.a2 * y;
        if (!(y === y)) y = 0.0;
        if (Math.abs(z1) < 1e-24 || !(z1 === z1)) z1 = 0.0;
        if (Math.abs(z2) < 1e-24 || !(z2 === z2)) z2 = 0.0;
        this.z1L = z1;
        this.z2L = z2;
        return y;
      }

      procR(x) {
        let y = this.b0 * x + this.z1R;
        let z1 = this.b1 * x - this.a1 * y + this.z2R;
        let z2 = this.b2 * x - this.a2 * y;
        if (!(y === y)) y = 0.0;
        if (Math.abs(z1) < 1e-24 || !(z1 === z1)) z1 = 0.0;
        if (Math.abs(z2) < 1e-24 || !(z2 === z2)) z2 = 0.0;
        this.z1R = z1;
        this.z2R = z2;
        return y;
      }
    }
  `;

  // --- Stage 0: Sample-Accurate Stereo Player with 12 Hz DC Guard & -6.02 dBFS Headroom ---
  const SIMPLE_PLAYER_CORE_SRC = `
    class SimplePlayerCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;
        this.srcL = null;
        this.srcR = null;
        this.srcLen = 0;
        this.readPos = 0;
        this.playing = false;
        this.stopping = false;
        this.loop = true;
        this.headroom = 0.5; // -6.02 dBFS exact working headroom
        this.dcCoef = Math.exp(-2.0 * Math.PI * 12.0 / this.sr);
        this.dcXL = 0.0; this.dcYL = 0.0;
        this.dcXR = 0.0; this.dcYR = 0.0;
        this.fadeGain = 0.0;
        this.fadeStep = 1.0 / Math.max(1, Math.round(0.005 * this.sr));
      }

      loadBuffers(left, right) {
        this.srcL = left;
        this.srcR = right || left;
        this.srcLen = left ? left.length : 0;
        this.seek(0);
      }

      seek(samplePos) {
        this.readPos = Math.max(0, Math.min(Math.max(0, this.srcLen - 1), Math.floor(samplePos || 0)));
        this.dcXL = 0.0; this.dcYL = 0.0;
        this.dcXR = 0.0; this.dcYR = 0.0;
        this.fadeGain = 0.0;
      }

      renderBlock(outL, outR) {
        const blockLen = outL.length;
        if (!this.srcL || this.srcLen === 0 || (!this.playing && this.fadeGain <= 0.0001)) {
          outL.fill(0);
          outR.fill(0);
          return false;
        }

        const srcL = this.srcL;
        const srcR = this.srcR;
        const srcLen = this.srcLen;
        const hr = this.headroom;
        const dcC = this.dcCoef;
        let ended = false;

        for (let i = 0; i < blockLen; i++) {
          if (this.playing && !this.stopping) {
            if (this.fadeGain < 1.0) this.fadeGain = Math.min(1.0, this.fadeGain + this.fadeStep);
          } else {
            if (this.fadeGain > 0.0) this.fadeGain = Math.max(0.0, this.fadeGain - this.fadeStep);
            if (this.fadeGain <= 0.0001) {
              this.playing = false;
              this.stopping = false;
              outL[i] = 0;
              outR[i] = 0;
              continue;
            }
          }

          let sL = 0.0, sR = 0.0;
          if (this.readPos < srcLen) {
            sL = srcL[this.readPos];
            sR = srcR[this.readPos];
            this.readPos++;
            if (this.readPos >= srcLen && this.loop) {
              this.readPos = 0;
            }
          } else if (this.loop) {
            this.readPos = 0;
            sL = srcL[0];
            sR = srcR[0];
            this.readPos = 1;
          } else {
            ended = true;
            this.playing = false;
          }

          const dcOutL = sL - this.dcXL + dcC * this.dcYL;
          this.dcXL = sL; this.dcYL = Math.abs(dcOutL) > 1e-20 ? dcOutL : 0.0;
          const dcOutR = sR - this.dcXR + dcC * this.dcYR;
          this.dcXR = sR; this.dcYR = Math.abs(dcOutR) > 1e-20 ? dcOutR : 0.0;

          const scale = this.fadeGain * hr;
          outL[i] = dcOutL * scale;
          outR[i] = dcOutR * scale;
        }
        return ended;
      }
    }
  `;

  // --- Stage 5B: ITU-R BS.1770-4 K-Weighted Loudness Meter Core (Live Short-Term & Offline Gated) ---
  const BS1770_CORE_SRC = `
    class BS1770LoudnessCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;
        // Stage 1: High-Shelf Pre-filter (BS.1770-4 exact bilinear design for any SR)
        const f1 = 1681.974450955533, G1 = 3.999843853973347, Q1 = 0.7071752369554196;
        const Vh = Math.pow(10.0, G1 / 20.0);
        const Vb = Math.pow(Vh, 0.4996667741545416);
        const K1 = Math.tan(Math.PI * f1 / this.sr);
        const d1 = 1.0 + K1 / Q1 + K1 * K1;
        this.s1 = {
          b0: (Vh + Vb * K1 / Q1 + K1 * K1) / d1,
          b1: (2.0 * (K1 * K1 - Vh)) / d1,
          b2: (Vh - Vb * K1 / Q1 + K1 * K1) / d1,
          a1: (2.0 * (K1 * K1 - 1.0)) / d1,
          a2: (1.0 - K1 / Q1 + K1 * K1) / d1,
          z1L: 0, z2L: 0, z1R: 0, z2R: 0
        };
        // Stage 2: RLB High-Pass
        const f2 = 38.13547087602444, Q2 = 0.5003270373238773;
        const K2 = Math.tan(Math.PI * f2 / this.sr);
        const d2 = 1.0 + K2 / Q2 + K2 * K2;
        this.s2 = {
          b0: 1.0 / d2,
          b1: -2.0 / d2,
          b2: 1.0 / d2,
          a1: (2.0 * (K2 * K2 - 1.0)) / d2,
          a2: (1.0 - K2 / Q2 + K2 * K2) / d2,
          z1L: 0, z2L: 0, z1R: 0, z2R: 0
        };

        this.stepLen = Math.max(1, Math.round(0.100 * this.sr));
        this.shortBlocks = new Float64Array(30); // 30 x 100ms = 3.0s Short-Term LUFS window
        this.fastBlocks = new Float64Array(4);   // 4 x 100ms = 400ms A/B match window
        this.stepAccum = 0.0;
        this.stepCount = 0;
        this.blockPtr = 0;
        this.shortSum = 0.0;
        this.fastSum = 0.0;
        this.shortTermLufs = -Infinity;
        this.fastRms = 0.0;
      }

      procFilter(f, xL, xR) {
        let yL = f.b0 * xL + f.z1L;
        let z1L = f.b1 * xL - f.a1 * yL + f.z2L;
        let z2L = f.b2 * xL - f.a2 * yL;
        if (!(yL === yL)) yL = 0.0;
        if (Math.abs(z1L) < 1e-24 || !(z1L === z1L)) z1L = 0.0;
        if (Math.abs(z2L) < 1e-24 || !(z2L === z2L)) z2L = 0.0;
        f.z1L = z1L; f.z2L = z2L;

        let yR = f.b0 * xR + f.z1R;
        let z1R = f.b1 * xR - f.a1 * yR + f.z2R;
        let z2R = f.b2 * xR - f.a2 * yR;
        if (!(yR === yR)) yR = 0.0;
        if (Math.abs(z1R) < 1e-24 || !(z1R === z1R)) z1R = 0.0;
        if (Math.abs(z2R) < 1e-24 || !(z2R === z2R)) z2R = 0.0;
        f.z1R = z1R; f.z2R = z2R;
        return yL * yL + yR * yR;
      }

      pushSample(xL, xR) {
        const y1L = this.s1.b0 * xL + this.s1.z1L;
        const s1z1L = this.s1.b1 * xL - this.s1.a1 * y1L + this.s1.z2L;
        const s1z2L = this.s1.b2 * xL - this.s1.a2 * y1L;
        this.s1.z1L = Math.abs(s1z1L) > 1e-24 ? s1z1L : 0.0;
        this.s1.z2L = Math.abs(s1z2L) > 1e-24 ? s1z2L : 0.0;

        const y1R = this.s1.b0 * xR + this.s1.z1R;
        const s1z1R = this.s1.b1 * xR - this.s1.a1 * y1R + this.s1.z2R;
        const s1z2R = this.s1.b2 * xR - this.s1.a2 * y1R;
        this.s1.z1R = Math.abs(s1z1R) > 1e-24 ? s1z1R : 0.0;
        this.s1.z2R = Math.abs(s1z2R) > 1e-24 ? s1z2R : 0.0;

        const y2L = this.s2.b0 * y1L + this.s2.z1L;
        const s2z1L = this.s2.b1 * y1L - this.s2.a1 * y2L + this.s2.z2L;
        const s2z2L = this.s2.b2 * y1L - this.s2.a2 * y2L;
        this.s2.z1L = Math.abs(s2z1L) > 1e-24 ? s2z1L : 0.0;
        this.s2.z2L = Math.abs(s2z2L) > 1e-24 ? s2z2L : 0.0;

        const y2R = this.s2.b0 * y1R + this.s2.z1R;
        const s2z1R = this.s2.b1 * y1R - this.s2.a1 * y2R + this.s2.z2R;
        const s2z2R = this.s2.b2 * y1R - this.s2.a2 * y2R;
        this.s2.z1R = Math.abs(s2z1R) > 1e-24 ? s2z1R : 0.0;
        this.s2.z2R = Math.abs(s2z2R) > 1e-24 ? s2z2R : 0.0;

        const e = y2L * y2L + y2R * y2R;
        this.stepAccum += e;
        this.stepCount++;
        if (this.stepCount >= this.stepLen) {
          const blk = this.stepAccum / this.stepCount;
          this.stepAccum = 0.0;
          this.stepCount = 0;

          const sIdx = this.blockPtr % 30;
          this.shortSum += blk - this.shortBlocks[sIdx];
          this.shortBlocks[sIdx] = blk;

          const fIdx = this.blockPtr % 4;
          this.fastSum += blk - this.fastBlocks[fIdx];
          this.fastBlocks[fIdx] = blk;

          this.blockPtr++;
          const nShort = Math.min(30, this.blockPtr);
          const meanShort = Math.max(0.0, this.shortSum / nShort);
          this.shortTermLufs = meanShort > 1e-11 ? (-0.691 + 10.0 * Math.log10(meanShort)) : -Infinity;

          const nFast = Math.min(4, this.blockPtr);
          const meanFast = Math.max(0.0, this.fastSum / nFast);
          this.fastRms = Math.sqrt(meanFast);
        }
      }

      static measureIntegratedLUFS(left, right, sampleRate) {
        const meter = new BS1770LoudnessCore(sampleRate);
        const len = left.length;
        const step = Math.max(1, Math.round(0.100 * sampleRate));
        const stepEnergies = [];
        let acc = 0.0, cnt = 0;
        for (let i = 0; i < len; i++) {
          const xL = left[i], xR = right[i];
          const y1L = meter.s1.b0 * xL + meter.s1.z1L;
          meter.s1.z1L = meter.s1.b1 * xL - meter.s1.a1 * y1L + meter.s1.z2L;
          meter.s1.z2L = meter.s1.b2 * xL - meter.s1.a2 * y1L;
          const y1R = meter.s1.b0 * xR + meter.s1.z1R;
          meter.s1.z1R = meter.s1.b1 * xR - meter.s1.a1 * y1R + meter.s1.z2R;
          meter.s1.z2R = meter.s1.b2 * xR - meter.s1.a2 * y1R;
          const y2L = meter.s2.b0 * y1L + meter.s2.z1L;
          meter.s2.z1L = meter.s2.b1 * y1L - meter.s2.a1 * y2L + meter.s2.z2L;
          meter.s2.z2L = meter.s2.b2 * y1L - meter.s2.a2 * y2L;
          const y2R = meter.s2.b0 * y1R + meter.s2.z1R;
          meter.s2.z1R = meter.s2.b1 * y1R - meter.s2.a1 * y2R + meter.s2.z2R;
          meter.s2.z2R = meter.s2.b2 * y1R - meter.s2.a2 * y2R;
          acc += y2L * y2L + y2R * y2R;
          cnt++;
          if (cnt >= step) {
            stepEnergies.push(acc / cnt);
            acc = 0.0;
            cnt = 0;
          }
        }
        if (cnt > step * 0.25) stepEnergies.push(acc / cnt);
        if (stepEnergies.length < 4) {
          const tot = stepEnergies.reduce((a, b) => a + b, 0) / Math.max(1, stepEnergies.length);
          return tot > 1e-11 ? (-0.691 + 10.0 * Math.log10(tot)) : -Infinity;
        }
        const blockZ = [];
        for (let i = 0; i <= stepEnergies.length - 4; i++) {
          blockZ.push(0.25 * (stepEnergies[i] + stepEnergies[i + 1] + stepEnergies[i + 2] + stepEnergies[i + 3]));
        }
        const absThresh = Math.pow(10.0, (-70.0 + 0.691) / 10.0);
        let absSum = 0.0, absCount = 0;
        for (let i = 0; i < blockZ.length; i++) {
          if (blockZ[i] > absThresh) { absSum += blockZ[i]; absCount++; }
        }
        if (absCount === 0) return -Infinity;
        const ungatedL = -0.691 + 10.0 * Math.log10(absSum / absCount);
        const relThresh = Math.pow(10.0, (ungatedL - 10.0 + 0.691) / 10.0);
        let relSum = 0.0, relCount = 0;
        for (let i = 0; i < blockZ.length; i++) {
          if (blockZ[i] > relThresh) { relSum += blockZ[i]; relCount++; }
        }
        if (relCount === 0) return -Infinity;
        return -0.691 + 10.0 * Math.log10(relSum / relCount);
      }
    }
  `;

  // --- Engine 3A: Preserved Airy Parallel LR4 112 Hz Studio Bass Add-On (Main Path Companion) ---
  const AIRY_BASS_CORE_SRC = `
    ${BIQUAD_DF2T_SRC}
    class AiryBassAddonCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;
        const Q_BUTT = Math.SQRT1_2;

        // Phase-Coherent LR4 Crossover at 112 Hz
        this.lp1 = new BiquadDF2T('lowpass', 112.0, Q_BUTT, 0, this.sr);
        this.lp2 = new BiquadDF2T('lowpass', 112.0, Q_BUTT, 0, this.sr);
        this.hp1 = new BiquadDF2T('highpass', 112.0, Q_BUTT, 0, this.sr);
        this.hp2 = new BiquadDF2T('highpass', 112.0, Q_BUTT, 0, this.sr);

        this.subCleaner = new BiquadDF2T('highpass', 26.0, Q_BUTT, 0, this.sr);
        this.airySubBell = new BiquadDF2T('peaking', 48.0, 0.75, 4.5, this.sr);
        this.kickWeightBell = new BiquadDF2T('peaking', 78.0, 0.90, 2.2, this.sr);
        this.sealLpf = new BiquadDF2T('lowpass', 118.0, Q_BUTT, 0, this.sr);

        this.bloomAtk = 1.0 - Math.exp(-1.0 / (0.006 * this.sr));
        this.bloomRel = 1.0 - Math.exp(-1.0 / (0.095 * this.sr));
        this.bloomSlow = 1.0 - Math.exp(-1.0 / (0.350 * this.sr));
        this.envFast = 0.0;
        this.envAvg = 0.0;

        this.subIsoHp = new BiquadDF2T('highpass', 32.0, Q_BUTT, 0, this.sr);
        this.subIsoLp = new BiquadDF2T('lowpass', 75.0, Q_BUTT, 0, this.sr);
        this.harmLpf = new BiquadDF2T('lowpass', 145.0, Q_BUTT, 0, this.sr);
        this.harmDcCoef = Math.exp(-2.0 * Math.PI * 24.0 / this.sr);
        this.harmDcXL = 0; this.harmDcYL = 0;
        this.harmDcXR = 0; this.harmDcYR = 0;

        this.guardAtk = 1.0 - Math.exp(-1.0 / (0.003 * this.sr));
        this.guardRel = 1.0 - Math.exp(-1.0 / (0.075 * this.sr));
        this.guardEnv = 0.0;

        this.amtSmooth = 0.0;
        this.amtCoef = 1.0 - Math.exp(-1.0 / (0.030 * this.sr));
      }

      processBlock(inL, inR, outL, outR, targetAmt) {
        const len = outL.length;

        // Always keep crossover filters warmed so parallel path stays phase-aligned
        const lp1 = this.lp1, lp2 = this.lp2;
        const hp1 = this.hp1, hp2 = this.hp2;
        const subCleaner = this.subCleaner;
        const airySubBell = this.airySubBell;
        const kickWeightBell = this.kickWeightBell;
        const sealLpf = this.sealLpf;
        const subIsoHp = this.subIsoHp, subIsoLp = this.subIsoLp, harmLpf = this.harmLpf;

        const bAtk = this.bloomAtk, bRel = this.bloomRel, bSlow = this.bloomSlow;
        const gAtk = this.guardAtk, gRel = this.guardRel;
        const dcC = this.harmDcCoef;
        const aCoef = this.amtCoef;

        for (let i = 0; i < len; i++) {
          this.amtSmooth += aCoef * (targetAmt - this.amtSmooth);
          const amt = this.amtSmooth;

          const xL = inL[i];
          const xR = inR[i];

          const highL = hp2.procL(hp1.procL(xL));
          const highR = hp2.procR(hp1.procR(xR));
          const lowL = lp2.procL(lp1.procL(xL));
          const lowR = lp2.procR(lp1.procR(xR));

          if (amt <= 0.0004) {
            outL[i] = highL + lowL;
            outR[i] = highR + lowR;
            continue;
          }

          let aL = subCleaner.procL(lowL);
          let aR = subCleaner.procR(lowR);

          aL = sealLpf.procL(kickWeightBell.procL(airySubBell.procL(aL)));
          aR = sealLpf.procR(kickWeightBell.procR(airySubBell.procR(aR)));

          const beatMag = 0.5 * (Math.abs(lowL) + Math.abs(lowR));
          this.envFast += (beatMag > this.envFast ? bAtk : bRel) * (beatMag - this.envFast);
          this.envAvg += bSlow * (beatMag - this.envAvg);
          const transientRatio = Math.max(0.0, Math.min(1.0, (this.envFast - this.envAvg) * 3.5));
          const bloomFactor = 1.0 + 0.25 * transientRatio;

          const sL = subIsoLp.procL(subIsoHp.procL(lowL));
          const sR = subIsoLp.procR(subIsoHp.procR(lowR));
          const sqL = sL * sL * 1.4;
          const sqR = sR * sR * 1.4;
          const hDcL = sqL - this.harmDcXL + dcC * this.harmDcYL;
          this.harmDcXL = sqL; this.harmDcYL = hDcL;
          const hDcR = sqR - this.harmDcXR + dcC * this.harmDcYR;
          this.harmDcXR = sqR; this.harmDcYR = hDcR;
          const warmL = harmLpf.procL(hDcL);
          const warmR = harmLpf.procR(hDcR);

          // Scaled tastefully so Airy transient bloom integrates seamlessly with the parallel Velvet Sub-Octave chain
          const drive = 0.82 * Math.pow(amt, 0.85) * bloomFactor;
          const addL = (aL + warmL * (0.11 * amt)) * drive;
          const addR = (aR + warmR * (0.11 * amt)) * drive;

          const addPeak = Math.max(Math.abs(addL), Math.abs(addR));
          this.guardEnv += (addPeak > this.guardEnv ? gAtk : gRel) * (addPeak - this.guardEnv);
          let guardGain = 1.0;
          if (this.guardEnv > 0.55) {
            const over = this.guardEnv - 0.55;
            const targetPeak = 0.55 + (over / (1.0 + over * 2.4));
            guardGain = targetPeak / this.guardEnv;
          }

          outL[i] = highL + lowL + addL * guardGain;
          outR[i] = highR + lowR + addR * guardGain;
        }
      }
    }
  `;

  // --- Engine 3B: Velvet Sub-Harmonic Frequency-Tracking Synthesizer (45-90 Hz -> 25-45 Hz Sine) ---
  const VELVET_SUB_SYNTH_CORE_SRC = `
    ${BIQUAD_DF2T_SRC}
    class VelvetSubSynthCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;
        const Q_BUTT = Math.SQRT1_2;

        // Isolate 45 Hz - 90 Hz fundamental region for clean frequency tracking
        this.trackHp = new BiquadDF2T('highpass', 45.0, Q_BUTT, 0, this.sr);
        this.trackLp = new BiquadDF2T('lowpass', 90.0, Q_BUTT, 0, this.sr);

        // Post-synthesis shaping for pure 25 Hz - 45 Hz sub-octave sine
        this.subHp = new BiquadDF2T('highpass', 24.0, Q_BUTT, 0, this.sr);
        this.subLp = new BiquadDF2T('lowpass', 48.0, Q_BUTT, 0, this.sr);

        this.minPeriod = this.sr / 92.0; // ~90 Hz fundamental
        this.maxPeriod = this.sr / 44.0; // ~45 Hz fundamental
        this.minInc = (2.0 * Math.PI * 25.0) / this.sr;
        this.maxInc = (2.0 * Math.PI * 45.0) / this.sr;

        this.prevTrack = 0.0;
        this.sampleCounter = 0.0;
        this.lastCrossTime = 0.0;
        this.p0 = this.sr / 64.0;
        this.p1 = this.sr / 64.0;
        this.p2 = this.sr / 64.0;

        this.phase = 0.0;
        this.phaseInc = (2.0 * Math.PI * 32.0) / this.sr;
        this.targetInc = this.phaseInc;
        this.incSmooth = 1.0 - Math.exp(-1.0 / (0.018 * this.sr));

        this.envAtk = 1.0 - Math.exp(-1.0 / (0.010 * this.sr));
        this.envRel = 1.0 - Math.exp(-1.0 / (0.075 * this.sr));
        this.fundEnv = 0.0;
        this.confidence = 0.0;
        this.confAtk = 1.0 - Math.exp(-1.0 / (0.022 * this.sr));
        this.confRel = 1.0 - Math.exp(-1.0 / (0.055 * this.sr));

        this.amtSmooth = 0.0;
        this.amtCoef = 1.0 - Math.exp(-1.0 / (0.030 * this.sr));
      }

      median3(a, b, c) {
        if ((a >= b && a <= c) || (a <= b && a >= c)) return a;
        if ((b >= a && b <= c) || (b <= a && b >= c)) return b;
        return c;
      }

      processBlock(inL, inR, outL, outR, targetAmt) {
        const len = outL.length;
        const trackHp = this.trackHp, trackLp = this.trackLp;
        const subHp = this.subHp, subLp = this.subLp;

        for (let i = 0; i < len; i++) {
          this.amtSmooth += this.amtCoef * (targetAmt - this.amtSmooth);
          const amt = this.amtSmooth;

          const xL = inL[i];
          const xR = inR[i];
          const mono = 0.5 * (xL + xR);

          // 45-90 Hz fundamental isolation
          const fSig = trackLp.procL(trackHp.procL(mono));
          const absF = Math.abs(fSig);
          this.fundEnv += (absF > this.fundEnv ? this.envAtk : this.envRel) * (absF - this.fundEnv);

          this.sampleCounter += 1.0;

          // Positive-going fractional zero-crossing period detection with median rejection
          if (this.prevTrack <= 0.0 && fSig > 0.0 && this.fundEnv > 0.005) {
            const frac = -this.prevTrack / Math.max(1e-9, fSig - this.prevTrack);
            const crossTime = (this.sampleCounter - 1.0) + frac;
            const period = crossTime - this.lastCrossTime;
            this.lastCrossTime = crossTime;

            if (period >= this.minPeriod && period <= this.maxPeriod) {
              this.p0 = this.p1;
              this.p1 = this.p2;
              this.p2 = period;
              const medPeriod = this.median3(this.p0, this.p1, this.p2);
              const spread = Math.abs(period - medPeriod) / Math.max(1.0, medPeriod);

              // Sub-octave angular increment: 2*pi / (2 * medPeriod) = pi / medPeriod
              const candInc = Math.PI / medPeriod;
              this.targetInc = Math.max(this.minInc, Math.min(this.maxInc, candInc));

              if (spread < 0.22) {
                this.confidence += (1.0 - this.confidence) * 0.45;
              }
            }
          }
          this.prevTrack = fSig;

          // Decay tracking confidence if signal drops below threshold or stops crossing
          const sinceCross = this.sampleCounter - this.lastCrossTime;
          const activeTrack = this.fundEnv > 0.006 && sinceCross < this.maxPeriod * 2.2;
          const targetConf = activeTrack ? Math.min(1.0, (this.fundEnv - 0.005) * 40.0) : 0.0;
          this.confidence += (targetConf > this.confidence ? this.confAtk : this.confRel) * (targetConf - this.confidence);

          this.phaseInc += this.incSmooth * (this.targetInc - this.phaseInc);
          this.phase += this.phaseInc;
          if (this.phase >= 6.283185307179586) this.phase -= 6.283185307179586;

          // Pure 25-45 Hz sine wave scaled to fundamental envelope & confidence
          const rawSub = Math.sin(this.phase) * this.fundEnv * 1.35 * this.confidence;
          const cleanSub = subLp.procL(subHp.procL(rawSub));

          // Subtle blend underneath original bass: -12 dB (0.251) up to -6 dB (0.501) relative to sub signal
          const subOctaveBlend = amt > 0.001 ? (0.251 + 0.250 * amt) * Math.min(1.0, amt * 3.0) : 0.0;

          outL[i] = xL + cleanSub * subOctaveBlend;
          outR[i] = xR + cleanSub * subOctaveBlend;
        }
      }
    }
  `;

  // --- Engine 4: Flagship Hybrid Spatial Reverb (4 Profiles, Pre-Delay, Wet Mud Cut, Sidechain Ducking) ---
  const DATTORRO_CORE_SRC = `
    ${BIQUAD_DF2T_SRC}
    const REVERB_PROFILES = {
      plate: { bwMin: 5200, bwMax: 6800, decayBase: 0.56, decaySpan: 0.28, dampBase: 0.14, dampSpan: 0.18, widthBase: 1.10, widthSpan: 0.35, erMix: 0.35, defaultPreMs: 18 },
      hall:  { bwMin: 3600, bwMax: 5200, decayBase: 0.66, decaySpan: 0.27, dampBase: 0.20, dampSpan: 0.26, widthBase: 1.25, widthSpan: 0.50, erMix: 0.62, defaultPreMs: 35 },
      room:  { bwMin: 4000, bwMax: 5600, decayBase: 0.38, decaySpan: 0.26, dampBase: 0.22, dampSpan: 0.24, widthBase: 0.95, widthSpan: 0.28, erMix: 0.72, defaultPreMs: 8 },
      lofi:  { bwMin: 2400, bwMax: 3800, decayBase: 0.60, decaySpan: 0.29, dampBase: 0.24, dampSpan: 0.30, widthBase: 1.15, widthSpan: 0.50, erMix: 0.55, defaultPreMs: 26 }
    };

    class Dattorro3DLoFiCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;
        const scale = this.sr / 29761.0;
        const s = (n) => Math.max(1, Math.round(n * scale));
        const pow2 = (n) => { let p = 64; while (p < n + 64) p <<= 1; return p; };
        const makeLine = (maxLen) => {
          const size = pow2(maxLen);
          return { buf: new Float32Array(size), mask: size - 1, wp: 0 };
        };

        this.preMax = Math.max(64, Math.round(0.085 * this.sr));
        this.preL = makeLine(this.preMax);
        this.preR = makeLine(this.preMax);
        this.preLenFloat = Math.max(1.0, 0.026 * this.sr);

        this.hpCoef = Math.exp(-2.0 * Math.PI * 175.0 / this.sr);
        this.hpXL = 0; this.hpYL = 0;
        this.hpXR = 0; this.hpYR = 0;

        this.erLineL = makeLine(Math.round(0.045 * this.sr));
        this.erLineR = makeLine(Math.round(0.045 * this.sr));
        this.erTapsL = [0.0062, 0.0114, 0.0178, 0.0231, 0.0289, 0.0338].map(t => Math.round(t * this.sr));
        this.erTapsR = [0.0067, 0.0121, 0.0172, 0.0239, 0.0283, 0.0345].map(t => Math.round(t * this.sr));
        this.itdSamples = Math.max(1, Math.round(0.00045 * this.sr));
        this.headShadowL = 0;
        this.headShadowR = 0;

        this.inApLen = [s(142), s(107), s(379), s(277)];
        this.inApGain = [0.74, 0.74, 0.62, 0.62];
        this.inAp = this.inApLen.map(len => makeLine(len));

        this.excursion = Math.max(1, Math.round(14 * scale));
        this.modApLBase = s(672);
        this.modApRBase = s(908);
        this.modApL = makeLine(this.modApLBase + this.excursion + 4);
        this.modApR = makeLine(this.modApRBase + this.excursion + 4);

        this.delL1Len = s(4453);
        this.delR1Len = s(4217);
        this.delL1 = makeLine(this.delL1Len);
        this.delR1 = makeLine(this.delR1Len);

        this.apL2Len = s(1800);
        this.apR2Len = s(2656);
        this.apL2 = makeLine(this.apL2Len);
        this.apR2 = makeLine(this.apR2Len);

        this.delL2Len = s(3720);
        this.delR2Len = s(3163);
        this.delL2 = makeLine(this.delL2Len);
        this.delR2 = makeLine(this.delR2Len);

        this.tapsL = { r1a: s(266), r1b: s(2974), apR2: s(1913), r2: s(1996), l1: s(1990), apL2: s(187), l2: s(1066) };
        this.tapsR = { l1a: s(353), l1b: s(3627), apL2: s(1228), l2: s(2673), r1: s(2111), apR2: s(335), r2: s(121) };

        this.bwState = 0;
        this.dampL = 0;
        this.dampR = 0;
        this.tankL = 0;
        this.tankR = 0;

        this.dcCoef = Math.exp(-2.0 * Math.PI * 18.0 / this.sr);
        this.dcXL = 0; this.dcYL = 0;
        this.dcXR = 0; this.dcYR = 0;

        this.lowMonoCoef = 1.0 - Math.exp(-2.0 * Math.PI * 200.0 / this.sr);
        this.sideLow = 0;

        this.wetMudCut = new BiquadDF2T('peaking', 300.0, 0.9, -3.0, this.sr);
        this.duckKeyBp = new BiquadDF2T('bandpass', 1200.0, 0.70, 0.0, this.sr);
        this.duckAtk = 1.0 - Math.exp(-1.0 / (0.005 * this.sr));
        this.duckRel = 1.0 - Math.exp(-1.0 / (0.160 * this.sr));
        this.duckEnv = 0.0;
        this.lastDuckGain = 1.0;

        this.lfoL = 0;
        this.lfoR = Math.PI * 0.5;
        this.orbitPhase = 0;
        this.lfoIncL = (2.0 * Math.PI * 0.41) / this.sr;
        this.lfoIncR = (2.0 * Math.PI * 0.59) / this.sr;
        this.orbitInc = (2.0 * Math.PI * 0.14) / this.sr;

        this.profile = 'lofi';
        this.mixSmooth = 0.0;
      }

      setProfile(name) {
        if (REVERB_PROFILES[name]) this.profile = name;
      }

      readTap(line, d) { return line.buf[(line.wp - d) & line.mask]; }
      readFrac(line, d) {
        const idx = line.wp - d;
        const i0 = Math.floor(idx);
        const f = idx - i0;
        const y0 = line.buf[i0 & line.mask];
        return y0 + f * (line.buf[(i0 + 1) & line.mask] - y0);
      }
      writeLine(line, v) { line.buf[line.wp] = v; line.wp = (line.wp + 1) & line.mask; }
      allpass(line, len, g, x) {
        const d = this.readTap(line, len);
        const v = x - g * d;
        this.writeLine(line, v);
        return d + g * v;
      }
      modAllpass(line, dFloat, g, x) {
        const d = this.readFrac(line, dFloat);
        const v = x - g * d;
        this.writeLine(line, v);
        return d + g * v;
      }

      processBlock(inL, inR, outL, outR, targetMix, duckAmt = 0.35, preDelayMs = 26, keyL = null, keyR = null) {
        const len = outL.length;
        if (targetMix <= 0.0005 && this.mixSmooth <= 0.0005) {
          this.lastDuckGain = 1.0;
          for (let i = 0; i < len; i++) {
            outL[i] = inL[i];
            outR[i] = inR[i];
          }
          return;
        }

        const prof = REVERB_PROFILES[this.profile] || REVERB_PROFILES.lofi;
        const targetPre = Math.max(1.0, Math.min(this.preMax - 2.0, (Math.max(0, Math.min(80, preDelayMs)) / 1000.0) * this.sr));
        const hpC = this.hpCoef;
        const dcC = this.dcCoef;
        const lowC = this.lowMonoCoef;
        const hasExtKey = Boolean(keyL && keyR);

        for (let i = 0; i < len; i++) {
          this.mixSmooth += 0.002 * (targetMix - this.mixSmooth);
          this.preLenFloat += 0.002 * (targetPre - this.preLenFloat);
          const m = this.mixSmooth;
          const dryL = inL[i];
          const dryR = inR[i];

          const kSig = hasExtKey ? 0.5 * (keyL[i] + keyR[i]) : this.duckKeyBp.procL(0.5 * (dryL + dryR));
          const kAbs = kSig < 0 ? -kSig : kSig;
          this.duckEnv += (kAbs > this.duckEnv ? this.duckAtk : this.duckRel) * (kAbs - this.duckEnv);
          const dNorm = Math.max(0.0, Math.min(1.0, (this.duckEnv - 0.025) * 6.0));
          const duckGain = (duckAmt > 0.001 && dNorm > 0.0001)
            ? Math.pow(10.0, (-6.5 * dNorm * duckAmt) / 20.0)
            : 1.0;
          this.lastDuckGain = duckGain;

          const hL = dryL - this.hpXL + hpC * this.hpYL;
          this.hpXL = dryL; this.hpYL = Math.abs(hL) > 1e-20 ? hL : 0.0;
          const hR = dryR - this.hpXR + hpC * this.hpYR;
          this.hpXR = dryR; this.hpYR = Math.abs(hR) > 1e-20 ? hR : 0.0;

          const pL = this.readFrac(this.preL, this.preLenFloat);
          const pR = this.readFrac(this.preR, this.preLenFloat);
          this.writeLine(this.preL, hL);
          this.writeLine(this.preR, hR);

          this.writeLine(this.erLineL, pL);
          this.writeLine(this.erLineR, pR);
          const erL = 0.22 * (
            this.readTap(this.erLineL, this.erTapsL[0]) * 0.90 -
            this.readTap(this.erLineR, this.erTapsL[1] + this.itdSamples) * 0.72 +
            this.readTap(this.erLineL, this.erTapsL[2]) * 0.65 -
            this.readTap(this.erLineR, this.erTapsL[3] + this.itdSamples) * 0.55 +
            this.readTap(this.erLineL, this.erTapsL[4]) * 0.48 -
            this.readTap(this.erLineR, this.erTapsL[5]) * 0.40
          );
          const erR = 0.22 * (
            this.readTap(this.erLineR, this.erTapsR[0]) * 0.90 -
            this.readTap(this.erLineL, this.erTapsR[1] + this.itdSamples) * 0.72 +
            this.readTap(this.erLineR, this.erTapsR[2]) * 0.65 -
            this.readTap(this.erLineL, this.erTapsR[3] + this.itdSamples) * 0.55 +
            this.readTap(this.erLineR, this.erTapsR[4]) * 0.48 -
            this.readTap(this.erLineL, this.erTapsR[5]) * 0.40
          );
          this.headShadowL += 0.35 * (erL - this.headShadowL);
          this.headShadowR += 0.35 * (erR - this.headShadowR);

          const bwHz = prof.bwMax - (prof.bwMax - prof.bwMin) * m;
          const bwCoef = 1.0 - Math.exp(-2.0 * Math.PI * bwHz / this.sr);
          const monoIn = 0.5 * (pL + pR);
          this.bwState += bwCoef * (monoIn - this.bwState);
          let diff = Math.abs(this.bwState) > 1e-20 ? this.bwState : 0.0;

          diff = this.allpass(this.inAp[0], this.inApLen[0], this.inApGain[0], diff);
          diff = this.allpass(this.inAp[1], this.inApLen[1], this.inApGain[1], diff);
          diff = this.allpass(this.inAp[2], this.inApLen[2], this.inApGain[2], diff);
          diff = this.allpass(this.inAp[3], this.inApLen[3], this.inApGain[3], diff);

          this.lfoL += this.lfoIncL; if (this.lfoL >= 6.283185307) this.lfoL -= 6.283185307;
          this.lfoR += this.lfoIncR; if (this.lfoR >= 6.283185307) this.lfoR -= 6.283185307;
          this.orbitPhase += this.orbitInc; if (this.orbitPhase >= 6.283185307) this.orbitPhase -= 6.283185307;

          const decay = prof.decayBase + prof.decaySpan * m;
          const damp = prof.dampBase + prof.dampSpan * m;

          let tL = diff + decay * this.tankR;
          tL = this.modAllpass(this.modApL, this.modApLBase + Math.sin(this.lfoL) * this.excursion, -0.68, tL);
          this.writeLine(this.delL1, tL);
          tL = this.readTap(this.delL1, this.delL1Len);
          this.dampL = tL * (1.0 - damp) + this.dampL * damp;
          tL = this.dampL * decay;
          tL = this.allpass(this.apL2, this.apL2Len, 0.48, tL);
          this.writeLine(this.delL2, tL);
          tL = this.readTap(this.delL2, this.delL2Len);
          const yL = tL - this.dcXL + dcC * this.dcYL;
          this.dcXL = tL; this.dcYL = yL;

          let tR = diff + decay * this.tankL;
          tR = this.modAllpass(this.modApR, this.modApRBase + Math.sin(this.lfoR) * this.excursion, -0.68, tR);
          this.writeLine(this.delR1, tR);
          tR = this.readTap(this.delR1, this.delR1Len);
          this.dampR = tR * (1.0 - damp) + this.dampR * damp;
          tR = this.dampR * decay;
          tR = this.allpass(this.apR2, this.apR2Len, 0.48, tR);
          this.writeLine(this.delR2, tR);
          tR = this.readTap(this.delR2, this.delR2Len);
          const yR = tR - this.dcXR + dcC * this.dcYR;
          this.dcXR = tR; this.dcYR = yR;

          this.tankL = (Math.abs(yL) > 1e-18 && yL === yL) ? yL : 0.0;
          this.tankR = (Math.abs(yR) > 1e-18 && yR === yR) ? yR : 0.0;

          const tailL = 0.62 * (
            this.readTap(this.delR1, this.tapsL.r1a) + this.readTap(this.delR1, this.tapsL.r1b) -
            this.readTap(this.apR2, this.tapsL.apR2) + this.readTap(this.delR2, this.tapsL.r2) -
            this.readTap(this.delL1, this.tapsL.l1) - this.readTap(this.apL2, this.tapsL.apL2) -
            this.readTap(this.delL2, this.tapsL.l2)
          ) + this.headShadowL * prof.erMix;

          const tailR = 0.62 * (
            this.readTap(this.delL1, this.tapsR.l1a) + this.readTap(this.delL1, this.tapsR.l1b) -
            this.readTap(this.apL2, this.tapsR.apL2) + this.readTap(this.delL2, this.tapsR.l2) -
            this.readTap(this.delR1, this.tapsR.r1) - this.readTap(this.apR2, this.tapsR.apR2) -
            this.readTap(this.delR2, this.tapsR.r2)
          ) + this.headShadowR * prof.erMix;

          const mid = 0.5 * (tailL + tailR);
          const side = 0.5 * (tailL - tailR);
          this.sideLow += lowC * (side - this.sideLow);
          const sideHigh = side - this.sideLow;
          const width = prof.widthBase + prof.widthSpan * m;
          const orbit = 0.10 * Math.sin(this.orbitPhase);
          let wL = (mid * 0.85 + sideHigh * width + this.sideLow * 0.5) * (1.0 + orbit);
          let wR = (mid * 0.85 - sideHigh * width - this.sideLow * 0.5) * (1.0 - orbit);

          wL = this.wetMudCut.procL(wL);
          wR = this.wetMudCut.procR(wR);

          const wetGain = Math.pow(m, 0.82) * 1.15 * duckGain;
          const dryGain = 1.0 - 0.38 * m * m;

          outL[i] = dryL * dryGain + wL * wetGain;
          outR[i] = dryR * dryGain + wR * wetGain;
        }
      }
    }
  `;

  // --- Engine 5: Calibrated 3-Band Adaptive High-Frequency Smoothness & De-Harshing ---
  const HF_SMOOTHNESS_CORE_SRC = `
    ${BIQUAD_DF2T_SRC}
    class HighFreqSmoothnessCore {
      constructor(sampleRate) {
        this.sr = sampleRate || 48000;

        // Stereo-linked sidechain detectors (1 kHz midband reference vs. 3.4 kHz presence, 6.8 kHz sibilance, 9.5 kHz+ air)
        this.refBp = new BiquadDF2T('bandpass', 1000.0, 0.65, 0, this.sr);
        this.presBp = new BiquadDF2T('bandpass', 3400.0, 1.20, 0, this.sr);
        this.sibBp = new BiquadDF2T('bandpass', 6800.0, 1.15, 0, this.sr);
        this.airHp = new BiquadDF2T('highpass', 9500.0, 0.707, 0, this.sr);

        // Smooth dynamic EQ stages (exact 0 dB unity bypass when reduction === 0)
        this.presEq = new BiquadDF2T('peaking', 3400.0, 1.20, 0.0, this.sr);
        this.sibEq = new BiquadDF2T('peaking', 6800.0, 1.15, 0.0, this.sr);
        this.airShelf = new BiquadDF2T('highshelf', 10500.0, 0.707, 0.0, this.sr);

        this.refAtk = 1.0 - Math.exp(-1.0 / (0.012 * this.sr));
        this.refRel = 1.0 - Math.exp(-1.0 / (0.120 * this.sr));
        this.hfAtk = 1.0 - Math.exp(-1.0 / (0.0025 * this.sr));
        this.hfRel = 1.0 - Math.exp(-1.0 / (0.055 * this.sr));
        this.grAtk = 1.0 - Math.exp(-1.0 / (0.003 * this.sr));
        this.grRel = 1.0 - Math.exp(-1.0 / (0.070 * this.sr));

        this.refSq = 0.0;
        this.presSq = 0.0;
        this.sibSq = 0.0;
        this.airSq = 0.0;

        this.presGrDb = 0.0;
        this.sibGrDb = 0.0;
        this.airGrDb = 0.0;

        this.amtSmooth = 0.0;
        this.revSmooth = 0.0;
        this.paramCoef = 1.0 - Math.exp(-1.0 / (0.030 * this.sr));
        this.ctrlStep = 4;
        this.ctrlCount = 0;
      }

      softExcess(val, thresh, knee) {
        const halfK = knee * 0.5;
        if (val <= thresh - halfK) return 0.0;
        if (val >= thresh + halfK) return val - thresh;
        const d = val - thresh + halfK;
        return (d * d) / (2.0 * knee);
      }

      processBlock(inL, inR, outL, outR, targetAmt, reverbMix) {
        const len = outL.length;
        if (targetAmt <= 0.0005 && this.amtSmooth <= 0.0005 &&
            Math.abs(this.presGrDb) < 0.01 && Math.abs(this.sibGrDb) < 0.01 && Math.abs(this.airGrDb) < 0.01) {
          for (let i = 0; i < len; i++) {
            outL[i] = inL[i];
            outR[i] = inR[i];
          }
          return;
        }

        const refBp = this.refBp, presBp = this.presBp, sibBp = this.sibBp, airHp = this.airHp;
        const presEq = this.presEq, sibEq = this.sibEq, airShelf = this.airShelf;

        for (let i = 0; i < len; i++) {
          this.amtSmooth += this.paramCoef * (targetAmt - this.amtSmooth);
          this.revSmooth += this.paramCoef * ((reverbMix || 0) - this.revSmooth);
          const amt = this.amtSmooth;

          const xL = inL[i];
          const xR = inR[i];

          // Stereo-linked RMS detectors so wide stereo hi-hats & reverb tails trigger equally with center vocals
          const rL = refBp.procL(xL), rR = refBp.procR(xR);
          const pL = presBp.procL(xL), pR = presBp.procR(xR);
          const sL = sibBp.procL(xL), sR = sibBp.procR(xR);
          const aL = airHp.procL(xL), aR = airHp.procR(xR);

          const rE = 0.5 * (rL * rL + rR * rR);
          const pE = 0.5 * (pL * pL + pR * pR);
          const sE = 0.5 * (sL * sL + sR * sR);
          const aE = 0.5 * (aL * aL + aR * aR);

          this.refSq += (rE > this.refSq ? this.refAtk : this.refRel) * (rE - this.refSq);
          this.presSq += (pE > this.presSq ? this.hfAtk : this.hfRel) * (pE - this.presSq);
          this.sibSq += (sE > this.sibSq ? this.hfAtk : this.hfRel) * (sE - this.sibSq);
          this.airSq += (aE > this.airSq ? this.hfAtk : this.hfRel) * (aE - this.airSq);

          this.ctrlCount++;
          if (this.ctrlCount >= this.ctrlStep) {
            this.ctrlCount = 0;

            const refRms = Math.max(Math.sqrt(this.refSq), 0.003);
            const presRms = Math.sqrt(this.presSq);
            const sibRms = Math.sqrt(this.sibSq);
            const airRms = Math.sqrt(this.airSq);

            const refDb = 20.0 * Math.log10(refRms + 1e-7);
            const presAbsDb = 20.0 * Math.log10(presRms + 1e-7);
            const sibAbsDb = 20.0 * Math.log10(sibRms + 1e-7);
            const airAbsDb = 20.0 * Math.log10(airRms + 1e-7);

            const presRelDb = presAbsDb - refDb;
            const sibRelDb = sibAbsDb - refDb;
            const airRelDb = airAbsDb - refDb;

            // Calibrated against pink-noise / modern-master spectral tilt (~-3.5 dB/oct)
            const revShift = 3.2 * this.revSmooth;
            const amtCurve = Math.pow(amt, 0.85);

            const presRelThresh = -6.5 - 7.5 * amtCurve - revShift;
            const sibRelThresh = -11.5 - 8.5 * amtCurve - revShift;
            const airRelThresh = -13.5 - 9.0 * amtCurve - revShift;

            const presAbsThresh = -22.0 - 12.0 * amtCurve - revShift;
            const sibAbsThresh = -26.0 - 12.0 * amtCurve - revShift;
            const airAbsThresh = -28.0 - 12.0 * amtCurve - revShift;

            const presGate = Math.max(0.0, Math.min(1.0, (presAbsDb + 42.0) / 8.0));
            const sibGate = Math.max(0.0, Math.min(1.0, (sibAbsDb + 46.0) / 8.0));
            const airGate = Math.max(0.0, Math.min(1.0, (airAbsDb + 50.0) / 8.0));

            const presEx = Math.max(
              this.softExcess(presRelDb, presRelThresh, 6.0),
              this.softExcess(presAbsDb, presAbsThresh, 6.0) * 0.90
            ) * presGate;
            const sibEx = Math.max(
              this.softExcess(sibRelDb, sibRelThresh, 6.0),
              this.softExcess(sibAbsDb, sibAbsThresh, 6.0) * 0.95
            ) * sibGate;
            const airEx = Math.max(
              this.softExcess(airRelDb, airRelThresh, 6.0),
              this.softExcess(airAbsDb, airAbsThresh, 6.0) * 0.90
            ) * airGate;

            const targetPresGr = -Math.min(6.5 * amt, presEx * (0.42 + 0.34 * amt));
            const targetSibGr = -Math.min(8.5 * amt, sibEx * (0.48 + 0.38 * amt));
            const targetAirGr = -Math.min(4.5 * amt, airEx * (0.34 + 0.28 * amt));

            const stepAtk = 1.0 - Math.pow(1.0 - this.grAtk, this.ctrlStep);
            const stepRel = 1.0 - Math.pow(1.0 - this.grRel, this.ctrlStep);

            this.presGrDb += (targetPresGr < this.presGrDb ? stepAtk : stepRel) * (targetPresGr - this.presGrDb);
            this.sibGrDb += (targetSibGr < this.sibGrDb ? stepAtk : stepRel) * (targetSibGr - this.sibGrDb);
            this.airGrDb += (targetAirGr < this.airGrDb ? stepAtk : stepRel) * (targetAirGr - this.airGrDb);

            presEq.setCoeffs('peaking', 3400.0, 1.20, this.presGrDb, this.sr);
            sibEq.setCoeffs('peaking', 6800.0, 1.15, this.sibGrDb, this.sr);
            airShelf.setCoeffs('highshelf', 10500.0, 0.707, this.airGrDb, this.sr);
          }

          let yL = presEq.procL(xL);
          let yR = presEq.procR(xR);
          yL = sibEq.procL(yL);
          yR = sibEq.procR(yR);
          outL[i] = airShelf.procL(yL);
          outR[i] = airShelf.procR(yR);
        }
      }
    }
  `;

  // --- Pure-JS Soft-Knee Stereo Compressor Core (Exact Offline Parity for Sub Punch & Master Protection) ---
  const SOFT_KNEE_COMP_CORE_SRC = `
    class SoftKneeCompressorCore {
      constructor(sampleRate, thresholdDb, kneeDb, ratio, attackSec, releaseSec) {
        this.sr = sampleRate || 48000;
        this.thresh = thresholdDb;
        this.knee = Math.max(0.0, kneeDb);
        this.ratio = Math.max(1.0, ratio);
        this.atkCoef = Math.exp(-1.0 / Math.max(1.0, attackSec * this.sr));
        this.relCoef = Math.exp(-1.0 / Math.max(1.0, releaseSec * this.sr));
        this.envDb = -96.0;
      }

      processBlock(inL, inR, outL, outR) {
        const len = outL.length;
        const T = this.thresh;
        const W = this.knee;
        const halfW = W * 0.5;
        const slope = 1.0 - (1.0 / this.ratio);
        const aC = this.atkCoef;
        const rC = this.relCoef;

        for (let i = 0; i < len; i++) {
          const xL = inL[i];
          const xR = inR[i];
          const peak = Math.max(Math.abs(xL), Math.abs(xR), 1e-6);
          const inDb = 20.0 * Math.log10(peak);

          if (inDb > this.envDb) {
            this.envDb = aC * this.envDb + (1.0 - aC) * inDb;
          } else {
            this.envDb = rC * this.envDb + (1.0 - rC) * inDb;
          }

          let grDb = 0.0;
          const over = this.envDb - T;
          if (W > 0.01) {
            if (over > -halfW && over < halfW) {
              const d = over + halfW;
              grDb = -slope * (d * d) / (2.0 * W);
            } else if (over >= halfW) {
              grDb = -slope * over;
            }
          } else if (over > 0.0) {
            grDb = -slope * over;
          }

          const g = grDb < -0.001 ? Math.pow(10.0, grDb / 20.0) : 1.0;
          outL[i] = xL * g;
          outR[i] = xR * g;
        }
      }
    }
  `;

  // --- Engine 6: 2x Oversampled 5ms Sliding-Window Lookahead True-Peak Brickwall Limiter ---
  const SOFT_BUS_GUARD_SRC = `
    function softBusGuardSample(x) {
      const ax = x < 0 ? -x : x;
      if (ax <= 1.0) return x;
      const ex = ax - 1.0;
      const clamped = 1.0 + 0.45 * Math.tanh(ex / 0.45);
      return x < 0 ? -clamped : clamped;
    }
  `;

  const LIMITER_CORE_SRC = `
    class LookaheadLimiterCore {
      constructor(sampleRate, ceiling = 0.985) {
        this.sr = sampleRate || 48000;
        this.ceiling = ceiling; // 0.985 before final 0.95 master gain -> <= -0.45 dBTP
        this.lookahead = Math.max(4, Math.round(0.005 * this.sr)); // 5ms exact lookahead
        let size = 64;
        while (size < this.lookahead + 64) size <<= 1;
        this.mask = size - 1;
        this.bufL = new Float32Array(size);
        this.bufR = new Float32Array(size);
        this.wp = 0;

        // O(1) monotonic deque for exact sliding-window peak lookahead
        this.dqVal = new Float32Array(size);
        this.dqIdx = new Float64Array(size);
        this.dqHead = 0;
        this.dqTail = 0;
        this.sampleIdx = 0;

        // 4-point history per channel for 4x Catmull-Rom inter-sample true-peak detection
        this.hL0 = 0; this.hL1 = 0; this.hL2 = 0;
        this.hR0 = 0; this.hR1 = 0; this.hR2 = 0;

        // 2x oversampled anti-aliasing decimator state
        this.oddPrevL = 0;
        this.oddPrevR = 0;
        this.osMix = 0.0;
        this.osRel = 1.0 - Math.exp(-1.0 / (0.012 * this.sr));

        this.gain = 1.0;
        this.atkCoef = Math.exp(-1.0 / Math.max(1.0, 0.0012 * this.sr));
        this.relCoef = Math.exp(-1.0 / Math.max(1.0, 0.060 * this.sr));

        this.volSmooth = 1.0;
        this.volCoef = 1.0 - Math.exp(-1.0 / (0.015 * this.sr));

        this.peakL = 0;
        this.peakR = 0;
        this.minGain = 1.0;
      }

      truePeak4x(y0, y1, y2, y3) {
        let m = Math.max(Math.abs(y1), Math.abs(y2));
        const a0 = -0.5 * y0 + 1.5 * y1 - 1.5 * y2 + 0.5 * y3;
        const a1 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
        const a2 = -0.5 * y0 + 0.5 * y2;
        const p1 = Math.abs(((a0 * 0.25 + a1) * 0.25 + a2) * 0.25 + y1);
        const p2 = Math.abs(((a0 * 0.50 + a1) * 0.50 + a2) * 0.50 + y1);
        const p3 = Math.abs(((a0 * 0.75 + a1) * 0.75 + a2) * 0.75 + y1);
        if (p1 > m) m = p1;
        if (p2 > m) m = p2;
        if (p3 > m) m = p3;
        return m;
      }

      hardBrickwall(x, ceil) {
        if (x > ceil) return ceil;
        if (x < -ceil) return -ceil;
        return x;
      }

      processBlock(inL, inR, outL, outR, targetVolGain, postScale = 1.0) {
        const len = outL.length;
        const mask = this.mask;
        const la = this.lookahead;
        const ceil = this.ceiling;
        const atk = this.atkCoef;
        const rel = this.relCoef;
        const vC = this.volCoef;
        const dqVal = this.dqVal;
        const dqIdx = this.dqIdx;
        const bufL = this.bufL;
        const bufR = this.bufR;

        for (let i = 0; i < len; i++) {
          this.volSmooth += vC * (targetVolGain - this.volSmooth);
          const sL = inL[i] * this.volSmooth;
          const sR = inR[i] * this.volSmooth;

          const tpL = this.truePeak4x(this.hL0, this.hL1, this.hL2, sL);
          const tpR = this.truePeak4x(this.hR0, this.hR1, this.hR2, sR);
          this.hL0 = this.hL1; this.hL1 = this.hL2; this.hL2 = sL;
          this.hR0 = this.hR1; this.hR1 = this.hR2; this.hR2 = sR;
          const curPeak = tpL > tpR ? tpL : tpR;

          const idxNow = this.sampleIdx++;
          while (this.dqHead !== this.dqTail) {
            const prevTail = (this.dqTail - 1) & mask;
            if (dqVal[prevTail] <= curPeak) this.dqTail = prevTail;
            else break;
          }
          dqVal[this.dqTail] = curPeak;
          dqIdx[this.dqTail] = idxNow;
          this.dqTail = (this.dqTail + 1) & mask;

          const minValid = idxNow - la;
          while (this.dqHead !== this.dqTail && dqIdx[this.dqHead] <= minValid) {
            this.dqHead = (this.dqHead + 1) & mask;
          }
          const winPeak = this.dqHead !== this.dqTail ? dqVal[this.dqHead] : curPeak;

          bufL[this.wp] = sL;
          bufR[this.wp] = sR;
          const rp = (this.wp - la) & mask;
          const d0L = bufL[(rp - 1) & mask], d1L = bufL[rp], d2L = bufL[(rp + 1) & mask], d3L = bufL[(rp + 2) & mask];
          const d0R = bufR[(rp - 1) & mask], d1R = bufR[rp], d2R = bufR[(rp + 1) & mask], d3R = bufR[(rp + 2) & mask];
          this.wp = (this.wp + 1) & mask;

          const desiredGain = winPeak > ceil ? (ceil / winPeak) : 1.0;
          if (desiredGain < this.gain) {
            this.gain = atk * this.gain + (1.0 - atk) * desiredGain;
          } else {
            this.gain = rel * this.gain + (1.0 - rel) * desiredGain;
            if (this.gain > 0.99999) this.gain = 1.0;
          }

          // 2x Lagrange half-band midpoint interpolation (zero passband ripple)
          const midL = 0.5625 * (d1L + d2L) - 0.0625 * (d0L + d3L);
          const midR = 0.5625 * (d1R + d2R) - 0.0625 * (d0R + d3R);

          const dPeak = Math.max(Math.abs(d1L), Math.abs(d1R));
          const midPeak = Math.max(Math.abs(midL), Math.abs(midR));
          const appliedGain = (dPeak * this.gain > ceil) ? (ceil / dPeak) : this.gain;
          const midGain = (midPeak * this.gain > ceil) ? (ceil / midPeak) : this.gain;

          const evenL = this.hardBrickwall(d1L * appliedGain, ceil);
          const evenR = this.hardBrickwall(d1R * appliedGain, ceil);
          const oddL = this.hardBrickwall(midL * midGain, ceil);
          const oddR = this.hardBrickwall(midR * midGain, ceil);

          // Anti-aliasing [0.25, 0.5, 0.25] decimator engaged smoothly during nonlinear limiting
          const limitingActive = (appliedGain < 0.998 || midGain < 0.998 || dPeak * this.gain > ceil * 0.96 || midPeak * this.gain > ceil * 0.96);
          if (limitingActive) {
            this.osMix = 1.0;
          } else {
            this.osMix += this.osRel * (0.0 - this.osMix);
          }
          const decL = 0.25 * this.oddPrevL + 0.5 * evenL + 0.25 * oddL;
          const decR = 0.25 * this.oddPrevR + 0.5 * evenR + 0.25 * oddR;
          this.oddPrevL = oddL;
          this.oddPrevR = oddR;

          const oL = this.osMix > 0.001 ? (evenL + (decL - evenL) * this.osMix) : evenL;
          const oR = this.osMix > 0.001 ? (evenR + (decR - evenR) * this.osMix) : evenR;
          outL[i] = oL;
          outR[i] = oR;

          const aL = Math.abs(oL * postScale);
          const aR = Math.abs(oR * postScale);
          if (aL > this.peakL) this.peakL = aL;
          if (aR > this.peakR) this.peakR = aR;
          if (appliedGain < this.minGain) this.minGain = appliedGain;
        }
      }
    }
  `;

  // Instantiate the exact same DSP cores on main thread for Offline Mastering Export
  const BiquadDF2T = new Function(`${BIQUAD_DF2T_SRC}; return BiquadDF2T;`)();
  const SimplePlayerCore = new Function(`${SIMPLE_PLAYER_CORE_SRC}; return SimplePlayerCore;`)();
  const AiryBassAddonCore = new Function(`${AIRY_BASS_CORE_SRC}; return AiryBassAddonCore;`)();
  const VelvetSubSynthCore = new Function(`${VELVET_SUB_SYNTH_CORE_SRC}; return VelvetSubSynthCore;`)();
  const Dattorro3DLoFiCore = new Function(`${DATTORRO_CORE_SRC}; return Dattorro3DLoFiCore;`)();
  const HighFreqSmoothnessCore = new Function(`${HF_SMOOTHNESS_CORE_SRC}; return HighFreqSmoothnessCore;`)();
  const SoftKneeCompressorCore = new Function(`${SOFT_KNEE_COMP_CORE_SRC}; return SoftKneeCompressorCore;`)();
  const LookaheadLimiterCore = new Function(`${LIMITER_CORE_SRC}; return LookaheadLimiterCore;`)();
  const BS1770LoudnessCore = new Function(`${BS1770_CORE_SRC}; return BS1770LoudnessCore;`)();
  const softBusGuardSample = new Function(`${SOFT_BUS_GUARD_SRC}; return softBusGuardSample;`)();

  // =========================================================================
  // 2. INLINE AUDIOWORKLET BLOB URLS
  // =========================================================================
  const PLAYER_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${SIMPLE_PLAYER_CORE_SRC}
    class SimplePlayerWorklet extends AudioWorkletProcessor {
      constructor() {
        super();
        this.core = new SimplePlayerCore(sampleRate);
        this.reportInterval = Math.max(256, Math.round(sampleRate / 30));
        this.reportCount = 0;

        this.port.onmessage = (e) => {
          const d = e.data;
          if (!d) return;
          if (d.type === 'load') {
            this.core.loadBuffers(d.left, d.right);
          } else if (d.type === 'play') {
            if (typeof d.pos === 'number') this.core.seek(d.pos);
            this.core.playing = true;
            this.core.stopping = false;
          } else if (d.type === 'pause') {
            this.core.stopping = true;
          } else if (d.type === 'seek') {
            this.core.seek(d.pos);
          } else if (d.type === 'params') {
            if (typeof d.loop === 'boolean') this.core.loop = d.loop;
          }
        };
      }

      process(inputs, outputs) {
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        const ended = this.core.renderBlock(out[0], out[1]);
        this.reportCount += out[0].length;
        if (ended) {
          this.port.postMessage({ type: 'ended' });
        } else if (this.reportCount >= this.reportInterval) {
          this.reportCount = 0;
          this.port.postMessage({ type: 'pos', pos: this.core.readPos });
        }
        return true;
      }
    }
    registerProcessor('simple-player', SimplePlayerWorklet);
  `], { type: 'application/javascript' }));

  const BASS_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${AIRY_BASS_CORE_SRC}
    class AiryBassAddonWorklet extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'amount', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        this.core = new AiryBassAddonCore(sampleRate);
      }
      process(inputs, outputs, parameters) {
        const inp = inputs[0];
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        if (!inp || inp.length === 0) {
          out[0].fill(0); out[1].fill(0);
          return true;
        }
        const inL = inp[0];
        const inR = inp[1] || inp[0];
        this.core.processBlock(inL, inR, out[0], out[1], parameters.amount[0]);
        return true;
      }
    }
    registerProcessor('airy-bass-addon', AiryBassAddonWorklet);
  `], { type: 'application/javascript' }));

  const VELVET_SUB_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${VELVET_SUB_SYNTH_CORE_SRC}
    class VelvetSubSynthWorklet extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'amount', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        this.core = new VelvetSubSynthCore(sampleRate);
      }
      process(inputs, outputs, parameters) {
        const inp = inputs[0];
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        if (!inp || inp.length === 0) {
          out[0].fill(0); out[1].fill(0);
          return true;
        }
        const inL = inp[0];
        const inR = inp[1] || inp[0];
        this.core.processBlock(inL, inR, out[0], out[1], parameters.amount[0]);
        return true;
      }
    }
    registerProcessor('velvet-sub-synth', VelvetSubSynthWorklet);
  `], { type: 'application/javascript' }));

  const REVERB_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${DATTORRO_CORE_SRC}
    class Dattorro3DLoFiWorklet extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'mix', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        this.core = new Dattorro3DLoFiCore(sampleRate);
        this.core.setProfile('lofi');
      }
      process(inputs, outputs, parameters) {
        const inp = inputs[0];
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        if (!inp || inp.length === 0) {
          out[0].fill(0); out[1].fill(0);
          return true;
        }
        const inL = inp[0], inR = inp[1] || inp[0];
        this.core.processBlock(inL, inR, out[0], out[1], parameters.mix[0], 0.35, 26, null, null);
        return true;
      }
    }
    registerProcessor('dattorro-3d-lofi-reverb', Dattorro3DLoFiWorklet);
  `], { type: 'application/javascript' }));

  const HF_SMOOTH_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${HF_SMOOTHNESS_CORE_SRC}
    class HighFreqSmoothnessWorklet extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [
          { name: 'amount', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
          { name: 'reverbMix', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }
        ];
      }
      constructor() {
        super();
        this.core = new HighFreqSmoothnessCore(sampleRate);
      }
      process(inputs, outputs, parameters) {
        const inp = inputs[0];
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        if (!inp || inp.length === 0) {
          out[0].fill(0); out[1].fill(0);
          return true;
        }
        const inL = inp[0];
        const inR = inp[1] || inp[0];
        this.core.processBlock(inL, inR, out[0], out[1], parameters.amount[0], parameters.reverbMix[0]);
        return true;
      }
    }
    registerProcessor('hf-smoothness-processor', HighFreqSmoothnessWorklet);
  `], { type: 'application/javascript' }));

  const LIMITER_WORKLET_URL = URL.createObjectURL(new Blob([`
    ${LIMITER_CORE_SRC}
    ${BS1770_CORE_SRC}
    class LookaheadLimiterWorklet extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [{ name: 'volume', defaultValue: 1.0, minValue: 0.0, maxValue: 2.5, automationRate: 'k-rate' }];
      }
      constructor() {
        super();
        this.core = new LookaheadLimiterCore(sampleRate);
        this.procLufs = new BS1770LoudnessCore(sampleRate);
        this.procTmpL = new Float32Array(256);
        this.procTmpR = new Float32Array(256);
        this.meterInterval = Math.max(256, Math.round(sampleRate / 24));
        this.meterCount = 0;
      }
      process(inputs, outputs, parameters) {
        const inp = inputs[0];
        const out = outputs[0];
        if (!out || out.length < 2) return true;
        if (!inp || inp.length === 0) {
          out[0].fill(0); out[1].fill(0);
          return true;
        }
        const len = out[0].length;
        const pL = len <= this.procTmpL.length ? this.procTmpL.subarray(0, len) : (this.procTmpL = new Float32Array(len));
        const pR = len <= this.procTmpR.length ? this.procTmpR.subarray(0, len) : (this.procTmpR = new Float32Array(len));
        const inL = inp[0], inR = inp[1] || inp[0];
        this.core.processBlock(inL, inR, pL, pR, parameters.volume[0], 0.95);

        for (let i = 0; i < len; i++) {
          out[0][i] = pL[i];
          out[1][i] = pR[i];
          this.procLufs.pushSample(pL[i] * 0.95, pR[i] * 0.95);
        }

        this.meterCount += len;
        if (this.meterCount >= this.meterInterval) {
          this.meterCount = 0;
          const grDb = this.core.minGain < 0.999 ? 20.0 * Math.log10(this.core.minGain) : 0.0;
          this.port.postMessage({
            peakL: this.core.peakL,
            peakR: this.core.peakR,
            grDb,
            shortTermLufs: this.procLufs.shortTermLufs
          });
          this.core.peakL = 0;
          this.core.peakR = 0;
          this.core.minGain = 1.0;
        }
        return true;
      }
    }
    registerProcessor('lookahead-limiter', LookaheadLimiterWorklet);
  `], { type: 'application/javascript' }));

  // =========================================================================
  // 3. APPLICATION STATE & DOM REFERENCES
  // =========================================================================
  const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.infinite_audio_labs';

  const DEFAULT_CONTROLS = {
    reverb: 0,
    bass: 0,
    hfSmooth: 0,
    volume: 100
  };

  const state = {
    ...DEFAULT_CONTROLS,
    loop: true,
    hasTrack: false,
    isPlaying: false,
    trackName: '',
    durationSec: 0,
    currentSample: 0,
    sampleRate: 48000,
    useFallback: false
  };

  function applyDefaultControls() {
    Object.assign(state, DEFAULT_CONTROLS);
  }

  const el = {
    toastContainer: document.getElementById('toast-container'),
    btnChangeHeader: document.getElementById('btn-change-header'),
    btnReset: document.getElementById('btn-reset'),
    btnExport: document.getElementById('btn-export'),
    btnExportOptions: document.getElementById('btn-export-options'),
    exportOptionsPanel: document.getElementById('export-options-panel'),
    exportBtnLabel: document.getElementById('export-btn-label'),
    exportProgress: document.getElementById('export-progress'),
    exportStatus: document.getElementById('export-status'),
    exportPct: document.getElementById('export-pct'),
    exportBar: document.getElementById('export-bar'),

    dropzone: document.getElementById('dropzone'),
    trackBar: document.getElementById('track-bar'),
    fileInput: document.getElementById('file-input'),
    btnBrowse: document.getElementById('btn-browse'),
    btnChangeTrack: document.getElementById('btn-change-track'),
    trackTitle: document.getElementById('track-title'),
    trackMeta: document.getElementById('track-meta'),

    specCanvas: document.getElementById('spectrum-canvas'),
    waveCanvas: document.getElementById('waveform-canvas'),
    waveformEmpty: document.getElementById('waveform-empty'),
    waveformDecoding: document.getElementById('waveform-decoding'),
    hoverTime: document.getElementById('hover-time'),

    btnSkipBack: document.getElementById('btn-skip-back'),
    btnPlay: document.getElementById('btn-play'),
    btnSkipFwd: document.getElementById('btn-skip-fwd'),
    iconPlay: document.getElementById('icon-play'),
    iconPause: document.getElementById('icon-pause'),
    timeCurrent: document.getElementById('time-current'),
    timeTotal: document.getElementById('time-total'),
    btnLoop: document.getElementById('btn-loop'),
    btnPresetDefault: document.getElementById('btn-preset-default'),

    meterLufs: document.getElementById('meter-lufs'),
    meterDb: document.getElementById('meter-db'),
    meterGr: document.getElementById('meter-gr'),
    meterL: document.getElementById('meter-l'),
    meterR: document.getElementById('meter-r'),
    meterGrBar: document.getElementById('meter-gr-bar'),

    sliderReverb: document.getElementById('slider-reverb'),
    valReverb: document.getElementById('val-reverb'),
    sliderBass: document.getElementById('slider-bass'),
    valBass: document.getElementById('val-bass'),
    sliderSmooth: document.getElementById('slider-smooth'),
    valSmooth: document.getElementById('val-smooth'),
    sliderVolume: document.getElementById('slider-volume'),
    valVolume: document.getElementById('val-volume'),

    proModal: document.getElementById('pro-modal'),
    proModalClose: document.getElementById('pro-modal-close'),
    proModalDismiss: document.getElementById('pro-modal-dismiss'),
    proFeatureName: document.getElementById('pro-feature-name'),
    proModalCta: document.getElementById('pro-modal-cta')
  };

  // Audio Graph Nodes
  let audioCtx = null;
  let decodedBuffer = null;
  let playerNode = null;
  let bassNode = null;
  let velvetSubNode = null;
  let mainHpf24 = null;
  let mainMudEq260 = null;
  let mainAlignDelay = null;
  let subLpf1 = null;
  let subLpf2 = null;
  let subPunchComp = null;
  let subWetGain = null;
  let bassSumBus = null;
  let reverbNode = null;
  let hfSmoothNode = null;
  let masterVolGain = null;
  let busGuardNode = null;
  let masterCompNode = null;
  let limiterNode = null;
  let masterFinalGain = null;
  let analyserFFT = null;
  let isExporting = false;

  // Fallback Nodes (if AudioWorklet is restricted)
  let fbSource = null;
  let fbStartCtxTime = 0;
  let fbStartOffset = 0;
  let fbSourceBus = null;
  let fbMainHpf24 = null;
  let fbMainMudEq260 = null;
  let fbBassGain = null;
  let fbConvolver = null;
  let fbWetGain = null;
  let fbDryGain = null;
  let fbHfPresEq = null;
  let fbHfSibEq = null;
  let fbVolGain = null;
  let fbCompressor = null;
  let fbFinalGain = null;

  // Visual State
  let waveformPeaks = null;
  let liveMeter = { peakL: 0, peakR: 0, grDb: 0 };
  let isScrubbing = false;

  // =========================================================================
  // 4. UTILITIES & PRO PLAY STORE MODAL
  // =========================================================================
  function showToast(msg, isError = false) {
    const div = document.createElement('div');
    div.className = `toast${isError ? ' error' : ''}`;
    div.textContent = msg;
    el.toastContainer.appendChild(div);
    requestAnimationFrame(() => div.classList.add('show'));
    setTimeout(() => {
      div.classList.remove('show');
      setTimeout(() => div.remove(), 240);
    }, 3000);
  }

  function openProModal(featureName) {
    if (!el.proModal) return;
    if (el.exportOptionsPanel && !el.exportOptionsPanel.hidden) {
      el.exportOptionsPanel.hidden = true;
      if (el.btnExportOptions) el.btnExportOptions.setAttribute('aria-expanded', 'false');
    }
    if (el.proFeatureName) {
      el.proFeatureName.textContent = featureName || 'This feature';
    }
    if (el.proModalCta) {
      el.proModalCta.href = PLAY_STORE_URL;
    }
    el.proModal.hidden = false;
    if (el.proModalCta) el.proModalCta.focus();
  }

  function closeProModal() {
    if (!el.proModal || el.proModal.hidden) return;
    el.proModal.hidden = true;
  }

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  function volumeToGain(pct) {
    if (pct <= 0) return 0.0;
    if (pct <= 100) return Math.pow(pct / 100, 1.45);
    return Math.pow(10, (((pct - 100) / 50) * 6.0) / 20);
  }

  function createFallbackLoFiIR(ctx) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 3.4);
    const buf = ctx.createBuffer(2, len, sr);
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);
    let lpL = 0, lpR = 0;
    const pre = Math.floor(0.026 * sr);
    for (let i = pre; i < len; i++) {
      const t = (i - pre) / sr;
      const env = Math.exp(-t * 1.45) * (1.0 - Math.exp(-t * 28.0));
      lpL += 0.24 * ((Math.random() * 2 - 1) - lpL);
      lpR += 0.24 * ((Math.random() * 2 - 1) - lpR);
      L[i] = lpL * env * 0.55;
      R[i] = lpR * env * 0.55;
    }
    return buf;
  }

  // =========================================================================
  // 5. INITIALIZE AUDIO GRAPH (AUDIOWORKLET + PARALLEL NATIVE WEB AUDIO)
  // =========================================================================
  async function ensureAudioGraph(resumeIfNeeded = false) {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC({ latencyHint: 'interactive' });
      state.sampleRate = audioCtx.sampleRate;
    }
    if (resumeIfNeeded && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
      try { await audioCtx.resume(); } catch (_) {}
    } else if (audioCtx.state === 'suspended') {
      try { audioCtx.resume().catch(() => {}); } catch (_) {}
    }
    if (analyserFFT) return;

    analyserFFT = audioCtx.createAnalyser();
    analyserFFT.fftSize = 2048;
    analyserFFT.smoothingTimeConstant = 0.70;
    analyserFFT.minDecibels = -85;
    analyserFFT.maxDecibels = -8;

    try {
      if (!audioCtx.audioWorklet) throw new Error('AudioWorklet unavailable');
      await Promise.all([
        audioCtx.audioWorklet.addModule(PLAYER_WORKLET_URL),
        audioCtx.audioWorklet.addModule(BASS_WORKLET_URL),
        audioCtx.audioWorklet.addModule(VELVET_SUB_WORKLET_URL),
        audioCtx.audioWorklet.addModule(REVERB_WORKLET_URL),
        audioCtx.audioWorklet.addModule(HF_SMOOTH_WORKLET_URL),
        audioCtx.audioWorklet.addModule(LIMITER_WORKLET_URL),
      ]);

      playerNode = new AudioWorkletNode(audioCtx, 'simple-player', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      playerNode.port.onmessage = (e) => {
        const d = e.data;
        if (d.type === 'pos' && !isScrubbing) {
          state.currentSample = d.pos;
          saveTabUiState(false);
        } else if (d.type === 'ended') {
          state.isPlaying = false;
          state.currentSample = 0;
          saveTabUiState(true);
          updatePlayUI();
        }
      };

      // Stage 1: Parallel Velvet Sub-Bass System (Main Path + Sub-Processing Path)
      mainHpf24 = audioCtx.createBiquadFilter();
      mainHpf24.type = 'highpass';
      mainHpf24.frequency.value = 24.0;
      mainHpf24.Q.value = 0.707;

      mainMudEq260 = audioCtx.createBiquadFilter();
      mainMudEq260.type = 'peaking';
      mainMudEq260.frequency.value = 260.0;
      mainMudEq260.Q.value = 1.4;
      mainMudEq260.gain.value = 0.0;

      bassNode = new AudioWorkletNode(audioCtx, 'airy-bass-addon', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });

      mainAlignDelay = audioCtx.createDelay(0.05);
      mainAlignDelay.delayTime.value = 0.006;

      subLpf1 = audioCtx.createBiquadFilter();
      subLpf1.type = 'lowpass';
      subLpf1.frequency.value = 95.0;
      subLpf1.Q.value = 0.707;

      subLpf2 = audioCtx.createBiquadFilter();
      subLpf2.type = 'lowpass';
      subLpf2.frequency.value = 95.0;
      subLpf2.Q.value = 0.707;

      velvetSubNode = new AudioWorkletNode(audioCtx, 'velvet-sub-synth', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });

      subPunchComp = audioCtx.createDynamicsCompressor();
      subPunchComp.threshold.value = -24.0;
      subPunchComp.knee.value = 12.0;
      subPunchComp.ratio.value = 4.0;
      subPunchComp.attack.value = 0.015;
      subPunchComp.release.value = 0.08;

      subWetGain = audioCtx.createGain();
      subWetGain.gain.value = 0.0;

      bassSumBus = audioCtx.createGain();
      bassSumBus.gain.value = 1.0;

      // Stage 2: 3D Dattorro Spatial Reverb (Combined Warm Lo-Fi)
      reverbNode = new AudioWorkletNode(audioCtx, 'dattorro-3d-lofi-reverb', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });

      // Stage 3: Adaptive High-Frequency Smoothness (post-reverb)
      hfSmoothNode = new AudioWorkletNode(audioCtx, 'hf-smoothness-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });

      // Stage 4: Headroom Restore (*2.0) + Track Volume -> Soft Guard -> 20:1 Comp -> 2x Limiter
      masterVolGain = audioCtx.createGain();
      masterVolGain.gain.value = 2.0;

      busGuardNode = audioCtx.createWaveShaper();
      const curveLen = 8193;
      const guardCurve = new Float32Array(curveLen);
      for (let i = 0; i < curveLen; i++) {
        const x = ((i / (curveLen - 1)) * 2.0 - 1.0) * 4.0;
        guardCurve[i] = softBusGuardSample(x);
      }
      const busGuardPre = audioCtx.createGain();
      busGuardPre.gain.value = 0.25;
      busGuardNode.curve = guardCurve;
      busGuardNode.oversample = '2x';

      masterCompNode = audioCtx.createDynamicsCompressor();
      masterCompNode.threshold.value = -1.5;
      masterCompNode.knee.value = 0.0;
      masterCompNode.ratio.value = 20.0;
      masterCompNode.attack.value = 0.001;
      masterCompNode.release.value = 0.05;

      limiterNode = new AudioWorkletNode(audioCtx, 'lookahead-limiter', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      limiterNode.port.onmessage = (e) => { liveMeter = e.data; };

      masterFinalGain = audioCtx.createGain();
      masterFinalGain.gain.value = 0.95;

      playerNode.connect(mainHpf24);
      mainHpf24.connect(mainMudEq260);
      mainMudEq260.connect(bassNode);
      bassNode.connect(mainAlignDelay);
      mainAlignDelay.connect(bassSumBus);

      playerNode.connect(subLpf1);
      subLpf1.connect(subLpf2);
      subLpf2.connect(velvetSubNode);
      velvetSubNode.connect(subPunchComp);
      subPunchComp.connect(subWetGain);
      subWetGain.connect(bassSumBus);

      bassSumBus.connect(reverbNode);
      reverbNode.connect(hfSmoothNode);
      hfSmoothNode.connect(masterVolGain);
      masterVolGain.connect(busGuardPre);
      busGuardPre.connect(busGuardNode);
      busGuardNode.connect(masterCompNode);
      masterCompNode.connect(limiterNode);
      limiterNode.connect(masterFinalGain);
      masterFinalGain.connect(analyserFFT);
      analyserFFT.connect(audioCtx.destination);

      state.useFallback = false;
    } catch (err) {
      console.warn('AudioWorklet unavailable, using compatibility Web Audio graph:', err);
      state.useFallback = true;

      fbSourceBus = audioCtx.createGain();
      const fbSumBus = audioCtx.createGain();

      fbMainHpf24 = audioCtx.createBiquadFilter();
      fbMainHpf24.type = 'highpass'; fbMainHpf24.frequency.value = 24; fbMainHpf24.Q.value = 0.707;
      fbMainMudEq260 = audioCtx.createBiquadFilter();
      fbMainMudEq260.type = 'peaking'; fbMainMudEq260.frequency.value = 260; fbMainMudEq260.Q.value = 1.4; fbMainMudEq260.gain.value = 0;
      const fbAlign = audioCtx.createDelay(0.05); fbAlign.delayTime.value = 0.006;

      const lp1 = audioCtx.createBiquadFilter(); lp1.type = 'lowpass'; lp1.frequency.value = 95; lp1.Q.value = 0.707;
      const lp2 = audioCtx.createBiquadFilter(); lp2.type = 'lowpass'; lp2.frequency.value = 95; lp2.Q.value = 0.707;
      const fbSubComp = audioCtx.createDynamicsCompressor();
      fbSubComp.threshold.value = -24; fbSubComp.knee.value = 12; fbSubComp.ratio.value = 4; fbSubComp.attack.value = 0.015; fbSubComp.release.value = 0.08;
      fbBassGain = audioCtx.createGain(); fbBassGain.gain.value = 0;

      fbSourceBus.connect(fbMainHpf24); fbMainHpf24.connect(fbMainMudEq260); fbMainMudEq260.connect(fbAlign); fbAlign.connect(fbSumBus);
      fbSourceBus.connect(lp1); lp1.connect(lp2); lp2.connect(fbSubComp); fbSubComp.connect(fbBassGain); fbBassGain.connect(fbSumBus);

      fbDryGain = audioCtx.createGain();
      fbWetGain = audioCtx.createGain();
      fbConvolver = audioCtx.createConvolver();
      fbConvolver.buffer = createFallbackLoFiIR(audioCtx);

      fbHfPresEq = audioCtx.createBiquadFilter();
      fbHfPresEq.type = 'peaking'; fbHfPresEq.frequency.value = 3400; fbHfPresEq.Q.value = 1.20; fbHfPresEq.gain.value = 0;
      fbHfSibEq = audioCtx.createBiquadFilter();
      fbHfSibEq.type = 'peaking'; fbHfSibEq.frequency.value = 6800; fbHfSibEq.Q.value = 1.15; fbHfSibEq.gain.value = 0;

      fbVolGain = audioCtx.createGain();
      fbCompressor = audioCtx.createDynamicsCompressor();
      fbCompressor.threshold.value = -1.5;
      fbCompressor.knee.value = 0;
      fbCompressor.ratio.value = 20;
      fbCompressor.attack.value = 0.001;
      fbCompressor.release.value = 0.05;

      fbFinalGain = audioCtx.createGain();
      fbFinalGain.gain.value = 0.95;

      fbSumBus.connect(fbDryGain);
      fbSumBus.connect(fbConvolver);
      fbConvolver.connect(fbWetGain);
      fbDryGain.connect(fbHfPresEq);
      fbWetGain.connect(fbHfPresEq);
      fbHfPresEq.connect(fbHfSibEq);
      fbHfSibEq.connect(fbVolGain);
      fbVolGain.connect(fbCompressor);
      fbCompressor.connect(fbFinalGain);
      fbFinalGain.connect(analyserFFT);
      analyserFFT.connect(audioCtx.destination);
    }

    applyDSP(true);
  }

  // =========================================================================
  // 5B. TAB-SCOPED SAVE STATE (SURVIVES SCREEN LOCK / RELOAD, RESETS ON CLOSE)
  // =========================================================================
  const SESSION_ID_KEY = 'ial_tab_session_id';
  const SESSION_UI_KEY = 'ial_tab_ui_state';
  const STATE_DB_NAME = 'infinite-audio-labs-state';
  const STATE_STORE = 'sessions';
  let activeTabSessionId = null;
  let lastUiSaveAt = 0;
  let lockHeldForId = null;

  function openStateDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(STATE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STATE_STORE)) {
          db.createObjectStore(STATE_STORE, { keyPath: 'sessionId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function holdSessionLock(sessionId) {
    if (!sessionId || lockHeldForId === sessionId) return;
    lockHeldForId = sessionId;
    try {
      if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
        navigator.locks.request(`ial_lock_${sessionId}`, () => new Promise(() => {}));
      }
    } catch (_) {}
  }

  function ensureTabSessionId() {
    if (activeTabSessionId) return activeTabSessionId;
    try {
      let existing = sessionStorage.getItem(SESSION_ID_KEY);
      if (!existing) {
        existing = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        sessionStorage.setItem(SESSION_ID_KEY, existing);
      }
      activeTabSessionId = existing;
      holdSessionLock(existing);
    } catch (_) {}
    return activeTabSessionId;
  }

  function saveTabUiState(force = true) {
    const now = performance.now();
    if (!force && (now - lastUiSaveAt) < 900) return;
    lastUiSaveAt = now;
    try {
      if (!activeTabSessionId && !state.hasTrack) return;
      const sid = ensureTabSessionId();
      if (!sid) return;
      sessionStorage.setItem(SESSION_UI_KEY, JSON.stringify({
        hasTrack: state.hasTrack,
        trackName: state.trackName,
        currentSample: Math.max(0, Math.floor(state.currentSample || 0)),
        reverb: state.reverb,
        bass: state.bass,
        hfSmooth: state.hfSmooth,
        volume: state.volume,
        loop: state.loop
      }));
    } catch (_) {}
  }

  async function saveUploadedFileToStateDb(fileName, mimeType, arrayBuffer) {
    try {
      const sid = ensureTabSessionId();
      if (!sid || !arrayBuffer) return;
      const db = await openStateDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STATE_STORE, 'readwrite');
        tx.objectStore(STATE_STORE).put({
          sessionId: sid,
          fileName,
          mimeType: mimeType || 'audio/*',
          fileBuffer: arrayBuffer,
          updatedAt: Date.now()
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  async function loadSessionRecordFromStateDb(sid) {
    try {
      const db = await openStateDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STATE_STORE, 'readonly');
        const req = tx.objectStore(STATE_STORE).get(sid);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return null;
    }
  }

  async function cleanupClosedTabSessions() {
    try {
      const db = await openStateDb();
      const keys = await new Promise((resolve, reject) => {
        const tx = db.transaction(STATE_STORE, 'readonly');
        const req = tx.objectStore(STATE_STORE).getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        let isClosed = true;
        if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
          isClosed = await navigator.locks.request(`ial_lock_${k}`, { ifAvailable: true }, (lock) => Boolean(lock));
        }
        if (isClosed) {
          await new Promise((resolve) => {
            const tx = db.transaction(STATE_STORE, 'readwrite');
            tx.objectStore(STATE_STORE).delete(k);
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          });
        }
      }
    } catch (_) {}
  }

  async function restoreTabSessionIfActive() {
    let savedId = null;
    let savedUi = null;
    try {
      savedId = sessionStorage.getItem(SESSION_ID_KEY);
      const rawUi = sessionStorage.getItem(SESSION_UI_KEY);
      if (rawUi) savedUi = JSON.parse(rawUi);
    } catch (_) {}

    if (!savedId) {
      cleanupClosedTabSessions();
      return;
    }

    activeTabSessionId = savedId;
    holdSessionLock(savedId);

    if (savedUi && typeof savedUi === 'object') {
      if (typeof savedUi.reverb === 'number') state.reverb = savedUi.reverb;
      if (typeof savedUi.bass === 'number') state.bass = savedUi.bass;
      if (typeof savedUi.hfSmooth === 'number') state.hfSmooth = savedUi.hfSmooth;
      if (typeof savedUi.volume === 'number') state.volume = savedUi.volume;
      if (typeof savedUi.loop === 'boolean') state.loop = savedUi.loop;
      syncUI();
    }

    if (!savedUi || !savedUi.hasTrack) return;

    try {
      const rec = await loadSessionRecordFromStateDb(savedId);
      if (!rec || !rec.fileBuffer || window.__ialUserReplacedTrack) return;

      el.waveformEmpty.classList.add('hidden');
      el.waveformDecoding.classList.remove('hidden');

      await ensureAudioGraph(false);
      const decoded = await audioCtx.decodeAudioData(rec.fileBuffer.slice(0));
      if (window.__ialUserReplacedTrack) return;

      const preserveSample = Math.max(0, Math.min(decoded.length - 1, Number(savedUi.currentSample) || 0));
      await loadBufferIntoStudio(decoded, rec.fileName || savedUi.trackName || 'track', { preserveSample });
    } catch (err) {
      console.warn('[SessionPersistence] Could not restore session:', err);
      el.waveformDecoding.classList.add('hidden');
      if (!state.hasTrack) el.waveformEmpty.classList.remove('hidden');
    }
  }

  // =========================================================================
  // 6. REAL-TIME DSP UPDATES & PUBLIC API
  // =========================================================================
  function applyBassDSP(immediate = false) {
    if (!audioCtx || !analyserFFT) return;
    const now = audioCtx.currentTime;
    const tc = immediate ? 0.002 : 0.030;
    const effBass = Math.max(0, Math.min(100, state.bass)) / 100.0;
    const mudCutDb = -2.5 * effBass;
    const subDriveGain = 1.25 * Math.pow(effBass, 0.88);

    if (bassNode && velvetSubNode && subWetGain && mainMudEq260) {
      bassNode.parameters.get('amount').setTargetAtTime(effBass, now, tc);
      velvetSubNode.parameters.get('amount').setTargetAtTime(effBass, now, tc);
      subWetGain.gain.setTargetAtTime(subDriveGain, now, tc);
      mainMudEq260.gain.setTargetAtTime(mudCutDb, now, tc);
    } else if (fbBassGain && fbMainMudEq260) {
      fbBassGain.gain.setTargetAtTime(1.55 * Math.pow(effBass, 0.88), now, tc);
      fbMainMudEq260.gain.setTargetAtTime(mudCutDb, now, tc);
    }
  }

  function setBassBoost(amount) {
    const clamped = Math.max(0, Math.min(100, Number(amount) || 0));
    state.bass = Math.round(clamped);
    if (el.sliderBass) {
      el.sliderBass.value = state.bass;
      el.sliderBass.style.setProperty('--val-p', (state.bass / 100).toFixed(6));
    }
    if (el.valBass) el.valBass.textContent = `+${state.bass}%`;
    applyBassDSP(false);
    saveTabUiState(true);
  }

  function applyDSP(immediate = false) {
    if (!audioCtx || !analyserFFT) return;
    const now = audioCtx.currentTime;
    const tc = immediate ? 0.002 : 0.030;

    if (playerNode) {
      playerNode.port.postMessage({ type: 'params', loop: state.loop });
    }

    applyBassDSP(immediate);

    const mix = state.reverb / 100.0;
    if (reverbNode) {
      reverbNode.parameters.get('mix').setTargetAtTime(mix, now, tc);
    } else if (fbWetGain && fbDryGain) {
      fbWetGain.gain.setTargetAtTime(Math.pow(mix, 0.82) * 1.1, now, tc);
      fbDryGain.gain.setTargetAtTime(1.0 - 0.35 * mix * mix, now, tc);
    }

    const smoothAmt = state.hfSmooth / 100.0;
    if (hfSmoothNode) {
      hfSmoothNode.parameters.get('amount').setTargetAtTime(smoothAmt, now, tc);
      hfSmoothNode.parameters.get('reverbMix').setTargetAtTime(mix, now, tc);
    } else if (fbHfPresEq && fbHfSibEq) {
      fbHfPresEq.gain.setTargetAtTime(-4.5 * smoothAmt, now, tc);
      fbHfSibEq.gain.setTargetAtTime(-6.0 * smoothAmt, now, tc);
    }

    const volGain = volumeToGain(state.volume);
    if (masterVolGain && limiterNode) {
      masterVolGain.gain.setTargetAtTime(volGain * 2.0, now, tc);
      limiterNode.parameters.get('volume').setTargetAtTime(1.0, now, tc);
    } else if (fbVolGain) {
      fbVolGain.gain.setTargetAtTime(volGain, now, tc);
    }
  }

  window.InfiniteAudioLabs = {
    setBassBoost,
    setReverb(pct) {
      state.reverb = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      syncUI();
    },
    setHighFreqSmoothness(pct) {
      state.hfSmooth = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      syncUI();
    },
    setVolume(pct) {
      state.volume = Math.max(0, Math.min(150, Math.round(Number(pct) || 0)));
      syncUI();
    },
    getState() {
      return { ...state };
    }
  };

  // =========================================================================
  // 7. TRANSPORT: PLAY / PAUSE / SEEK / SKIP
  // =========================================================================
  async function startPlayback(fromSample = state.currentSample) {
    if (!decodedBuffer) return;
    await ensureAudioGraph(true);
    if (audioCtx.state === 'suspended') await audioCtx.resume();

    const maxSample = Math.max(0, decodedBuffer.length - 1);
    const pos = Math.max(0, Math.min(maxSample, fromSample));
    state.currentSample = pos;
    state.isPlaying = true;

    if (playerNode) {
      playerNode.port.postMessage({ type: 'play', pos });
    } else {
      stopFallback();
      fbStartCtxTime = audioCtx.currentTime;
      fbStartOffset = pos / decodedBuffer.sampleRate;
      fbSource = audioCtx.createBufferSource();
      fbSource.buffer = decodedBuffer;
      fbSource.loop = state.loop;
      fbSource.connect(fbSourceBus);
      fbSource.start(0, fbStartOffset);
      fbSource.onended = () => {
        if (state.isPlaying && !state.loop) {
          state.isPlaying = false;
          state.currentSample = 0;
          updatePlayUI();
        }
      };
    }
    updatePlayUI();
  }

  function stopFallback() {
    if (fbSource) {
      try { fbSource.onended = null; fbSource.stop(); fbSource.disconnect(); } catch (_) {}
      fbSource = null;
    }
  }

  function pausePlayback() {
    if (!state.isPlaying) return;
    if (playerNode) {
      playerNode.port.postMessage({ type: 'pause' });
    } else if (fbSource && decodedBuffer) {
      const elapsed = audioCtx.currentTime - fbStartCtxTime;
      const sec = (fbStartOffset + elapsed) % decodedBuffer.duration;
      state.currentSample = Math.floor(sec * decodedBuffer.sampleRate);
      stopFallback();
    }
    state.isPlaying = false;
    saveTabUiState(true);
    updatePlayUI();
  }

  function seekToFraction(frac) {
    if (!decodedBuffer) return;
    const clamped = Math.max(0, Math.min(0.999, frac));
    const targetSample = Math.floor(clamped * decodedBuffer.length);
    state.currentSample = targetSample;
    saveTabUiState(true);
    if (playerNode) {
      playerNode.port.postMessage({ type: 'seek', pos: targetSample });
    } else if (state.isPlaying) {
      startPlayback(targetSample);
    }
  }

  function skipBySeconds(deltaSec) {
    if (!decodedBuffer) return;
    const deltaSamples = Math.round(deltaSec * decodedBuffer.sampleRate);
    const nextSample = Math.max(0, Math.min(decodedBuffer.length - 1, state.currentSample + deltaSamples));
    state.currentSample = nextSample;
    saveTabUiState(true);
    if (playerNode) {
      playerNode.port.postMessage({ type: 'seek', pos: nextSample });
    } else if (state.isPlaying) {
      startPlayback(nextSample);
    }
  }

  // =========================================================================
  // 8. TRACK LOADING
  // =========================================================================
  async function loadBufferIntoStudio(buffer, name, opts = {}) {
    await ensureAudioGraph(false);
    pausePlayback();

    decodedBuffer = buffer;
    state.trackName = name;
    state.hasTrack = true;
    state.durationSec = buffer.duration;
    state.currentSample = Math.max(0, Math.min(buffer.length - 1, opts.preserveSample || 0));

    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;

    if (playerNode) {
      const leftCopy = new Float32Array(left);
      const rightCopy = new Float32Array(right);
      playerNode.port.postMessage(
        { type: 'load', left: leftCopy, right: rightCopy },
        [leftCopy.buffer, rightCopy.buffer]
      );
      if (state.currentSample > 0) {
        playerNode.port.postMessage({ type: 'seek', pos: state.currentSample });
      }
    }

    const bars = 360;
    const peaks = new Float32Array(bars);
    const step = Math.max(1, Math.floor(left.length / bars));
    let maxP = 0.001;
    for (let i = 0; i < bars; i++) {
      let p = 0;
      const start = i * step;
      const end = Math.min(left.length, start + step);
      const stride = Math.max(1, Math.floor((end - start) / 40));
      for (let j = start; j < end; j += stride) {
        const v = Math.max(Math.abs(left[j]), Math.abs(right[j]));
        if (v > p) p = v;
      }
      peaks[i] = p;
      if (p > maxP) maxP = p;
    }
    for (let i = 0; i < bars; i++) peaks[i] /= maxP;
    waveformPeaks = peaks;
    if (typeof rebuildWaveformCache === 'function') rebuildWaveformCache();

    const baseMeta = `${buffer.numberOfChannels === 2 ? 'Stereo' : 'Mono'} · ${formatTime(buffer.duration)}`;
    el.dropzone.classList.add('hidden');
    el.trackBar.classList.add('visible');
    el.btnChangeHeader.style.display = 'inline-flex';
    el.trackTitle.textContent = name;
    el.trackMeta.textContent = `${baseMeta} · Ready`;

    el.waveformEmpty.classList.add('hidden');
    el.waveformDecoding.classList.add('hidden');
    el.btnPlay.disabled = false;
    el.btnSkipBack.disabled = false;
    el.btnSkipFwd.disabled = false;
    el.btnExport.disabled = false;

    applyDSP(true);
    updatePlayUI();
    saveTabUiState(true);
  }

  async function handleFileUpload(file) {
    try {
      window.__ialUserReplacedTrack = true;
      pausePlayback();
      el.waveformEmpty.classList.add('hidden');
      el.waveformDecoding.classList.remove('hidden');

      await ensureAudioGraph(false);
      const arrayBuf = await file.arrayBuffer();
      const rawCopy = arrayBuf.slice(0);
      const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
      applyDefaultControls();
      syncUI();
      await loadBufferIntoStudio(decoded, file.name);
      setTimeout(() => saveUploadedFileToStateDb(file.name, file.type, rawCopy), 150);
      showToast(`Loaded "${file.name}"`);
    } catch (err) {
      console.error(err);
      el.waveformDecoding.classList.add('hidden');
      if (!state.hasTrack) el.waveformEmpty.classList.remove('hidden');
      showToast('Could not decode this audio file. Try MP3, WAV, M4A, OGG, or FLAC.', true);
    } finally {
      el.fileInput.value = '';
    }
  }

  // =========================================================================
  // 9. UPGRADED 64-BAR MULTI-LAYERED LIQUID SPECTRUM VISUALIZER
  // =========================================================================
  const specCtx = el.specCanvas.getContext('2d');
  const waveCtx = el.waveCanvas.getContext('2d');
  const NUM_BARS = 64;
  const rawTargets = new Float32Array(NUM_BARS);
  const barHeights = new Float32Array(NUM_BARS);
  const barVelocities = new Float32Array(NUM_BARS);
  const peakCaps = new Float32Array(NUM_BARS);
  const peakHold = new Float32Array(NUM_BARS);
  const peakVel = new Float32Array(NUM_BARS);
  let fftBins = null;
  let liveBlend = 0.0;
  let bassGlowEnergy = 0.0;
  let specCssW = 640, specCssH = 140;
  let waveCssW = 640, waveCssH = 68;
  let cachedDpr = 1;
  let lastRenderDrawMs = 0;
  const waveGrayCanvas = document.createElement('canvas');
  const waveBlueCanvas = document.createElement('canvas');
  const waveGrayCtx = waveGrayCanvas.getContext('2d');
  const waveBlueCtx = waveBlueCanvas.getContext('2d');

  function rebuildWaveformCache() {
    const ww = Math.max(1, waveCssW);
    const wh = Math.max(1, waveCssH);
    const dpr = cachedDpr || 1;
    const pw = Math.max(1, Math.floor(ww * dpr));
    const ph = Math.max(1, Math.floor(wh * dpr));
    if (waveGrayCanvas.width !== pw || waveGrayCanvas.height !== ph) {
      waveGrayCanvas.width = pw; waveGrayCanvas.height = ph;
      waveBlueCanvas.width = pw; waveBlueCanvas.height = ph;
    }
    waveGrayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    waveBlueCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    waveGrayCtx.clearRect(0, 0, ww, wh);
    waveBlueCtx.clearRect(0, 0, ww, wh);
    if (!waveformPeaks) return;
    const n = waveformPeaks.length;
    const bw = ww / n;
    const barDrawW = Math.max(1, bw - 0.8);
    const midY = wh * 0.5;
    waveGrayCtx.fillStyle = '#CBD5E1';
    waveBlueCtx.fillStyle = '#2563EB';
    for (let i = 0; i < n; i++) {
      const x = i * bw;
      const amp = Math.max(0.06, waveformPeaks[i]) * (wh * 0.42);
      waveGrayCtx.fillRect(x, midY - amp, barDrawW, amp * 2);
      waveBlueCtx.fillRect(x, midY - amp, barDrawW, amp * 2);
    }
  }

  function resizeCanvases() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cachedDpr = dpr;
    const sRect = el.specCanvas.parentElement.getBoundingClientRect();
    specCssW = Math.max(1, sRect.width);
    specCssH = Math.max(1, sRect.height);
    el.specCanvas.width = Math.max(1, Math.floor(specCssW * dpr));
    el.specCanvas.height = Math.max(1, Math.floor(specCssH * dpr));
    specCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const wRect = el.waveCanvas.parentElement.getBoundingClientRect();
    waveCssW = Math.max(1, wRect.width);
    waveCssH = Math.max(1, wRect.height);
    el.waveCanvas.width = Math.max(1, Math.floor(waveCssW * dpr));
    el.waveCanvas.height = Math.max(1, Math.floor(waveCssH * dpr));
    waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    rebuildWaveformCache();
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
    ctx.fill();
  }

  function renderLoop(timestamp) {
    requestAnimationFrame(renderLoop);
    const nowMs = timestamp || performance.now();
    lastRenderDrawMs = nowMs;
    const t = nowMs * 0.001;

    if (state.isPlaying && state.useFallback && fbSource && decodedBuffer) {
      const elapsed = (audioCtx.currentTime - fbStartCtxTime);
      const sec = (fbStartOffset + elapsed) % decodedBuffer.duration;
      state.currentSample = Math.floor(sec * decodedBuffer.sampleRate);
    }

    // --- A. 64-Bar Multi-Layered Liquid Spectrum Visualizer (Zero layout reads, zero shadowBlur stalls) ---
    const sw = specCssW;
    const sh = specCssH;
    specCtx.clearRect(0, 0, sw, sh);

    const baselineY = sh * 0.76;
    const maxBarH = baselineY - 16;
    const reflMaxH = sh - baselineY - 6;

    const padX = 14;
    const usableW = sw - padX * 2;
    const slotW = usableW / NUM_BARS;
    const barW = Math.max(2.2, slotW * 0.60);
    const barOffset = (slotW - barW) * 0.5;

    const isLive = Boolean(analyserFFT && state.isPlaying);
    liveBlend += ((isLive ? 1.0 : 0.0) - liveBlend) * 0.08;

    if (isLive) {
      if (!fftBins || fftBins.length !== analyserFFT.frequencyBinCount) {
        fftBins = new Uint8Array(analyserFFT.frequencyBinCount);
      }
      analyserFFT.getByteFrequencyData(fftBins);
    }

    const sr = audioCtx ? audioCtx.sampleRate : 48000;
    const nyquist = sr * 0.5;
    const binCount = fftBins ? fftBins.length : 1024;
    const minFreq = 24;
    const maxFreq = Math.min(18000, nyquist * 0.95);
    const logRatio = Math.log(maxFreq / minFreq);

    let subSum = 0;
    let subCount = 0;
    for (let i = 0; i < NUM_BARS; i++) {
      const w1 = Math.sin(t * 1.85 - i * 0.21) * 0.5 + 0.5;
      const w2 = Math.sin(t * 1.12 + i * 0.13) * 0.5 + 0.5;
      const w3 = Math.sin(t * 0.65 - i * 0.07) * 0.5 + 0.5;
      const arch = Math.sin((i / (NUM_BARS - 1)) * Math.PI);
      const idleVal = 0.055 + (0.085 * w1 + 0.055 * w2 + 0.035 * w3) * (0.35 + 0.65 * arch);

      let liveVal = 0.02;
      if (isLive && fftBins) {
        const f0 = minFreq * Math.exp((i / NUM_BARS) * logRatio);
        const f1 = minFreq * Math.exp(((i + 1) / NUM_BARS) * logRatio);
        const b0 = Math.max(1, Math.floor((f0 / nyquist) * binCount));
        const b1 = Math.min(binCount - 1, Math.max(b0, Math.ceil((f1 / nyquist) * binCount)));

        let peak = 0;
        let sum = 0;
        for (let b = b0; b <= b1; b++) {
          const v = fftBins[b] / 255.0;
          if (v > peak) peak = v;
          sum += v;
        }
        const avg = sum / (b1 - b0 + 1);
        const raw = peak * 0.65 + avg * 0.35;
        const tilt = 0.90 + 0.24 * (i / NUM_BARS);
        liveVal = Math.min(1.0, Math.pow(raw * tilt, 1.12));

        if (f0 <= 110) {
          subSum += liveVal;
          subCount++;
        }
      }

      rawTargets[i] = idleVal * (1.0 - liveBlend) + liveVal * liveBlend;
    }

    const targetBassGlow = subCount > 0 ? (subSum / subCount) * liveBlend : 0.0;
    bassGlowEnergy += (targetBassGlow - bassGlowEnergy) * 0.16;

    for (let i = 0; i < NUM_BARS; i++) {
      const prev = rawTargets[i > 0 ? i - 1 : 0];
      const next = rawTargets[i < NUM_BARS - 1 ? i + 1 : NUM_BARS - 1];
      const blended = rawTargets[i] * 0.72 + (prev + next) * 0.14;

      const cur = barHeights[i];
      if (blended > cur) {
        barVelocities[i] += (blended - cur) * 0.38;
        barVelocities[i] *= 0.60;
        barHeights[i] = Math.min(1.0, cur + barVelocities[i]);
      } else {
        barVelocities[i] *= 0.45;
        barHeights[i] = cur + (blended - cur) * 0.14;
      }

      if (barHeights[i] >= peakCaps[i]) {
        peakCaps[i] = barHeights[i];
        peakHold[i] = 10;
        peakVel[i] = 0;
      } else if (peakHold[i] > 0) {
        peakHold[i]--;
      } else {
        peakVel[i] += 0.00052;
        peakCaps[i] = Math.max(barHeights[i], peakCaps[i] - peakVel[i]);
      }
    }

    if (bassGlowEnergy > 0.015) {
      const auraX = padX + usableW * 0.17;
      const auraY = baselineY - maxBarH * 0.28;
      const auraR = Math.max(90, sw * 0.26) * (0.85 + 0.35 * bassGlowEnergy);
      const auraGrad = specCtx.createRadialGradient(auraX, auraY, 6, auraX, auraY, auraR);
      auraGrad.addColorStop(0.0, `rgba(37, 99, 235, ${(0.18 * bassGlowEnergy).toFixed(3)})`);
      auraGrad.addColorStop(0.55, `rgba(59, 130, 246, ${(0.07 * bassGlowEnergy).toFixed(3)})`);
      auraGrad.addColorStop(1.0, 'rgba(37, 99, 235, 0.0)');
      specCtx.fillStyle = auraGrad;
      specCtx.fillRect(0, 0, sw, baselineY);
    }

    specCtx.beginPath();
    const firstX = padX + barOffset + barW * 0.5;
    const firstY = baselineY - Math.max(4, barHeights[0] * maxBarH * 0.92);
    specCtx.moveTo(firstX, baselineY);
    specCtx.lineTo(firstX, firstY);

    for (let i = 0; i < NUM_BARS - 1; i++) {
      const x1 = padX + i * slotW + barOffset + barW * 0.5;
      const y1 = baselineY - Math.max(4, barHeights[i] * maxBarH * 0.92);
      const x2 = padX + (i + 1) * slotW + barOffset + barW * 0.5;
      const y2 = baselineY - Math.max(4, barHeights[i + 1] * maxBarH * 0.92);
      specCtx.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
    }
    const lastX = padX + (NUM_BARS - 1) * slotW + barOffset + barW * 0.5;
    const lastY = baselineY - Math.max(4, barHeights[NUM_BARS - 1] * maxBarH * 0.92);
    specCtx.lineTo(lastX, lastY);
    specCtx.lineTo(lastX, baselineY);
    specCtx.closePath();

    const ribbonAlpha = 0.08 + 0.04 * liveBlend;
    specCtx.fillStyle = `rgba(37, 99, 235, ${ribbonAlpha.toFixed(3)})`;
    specCtx.fill();

    specCtx.beginPath();
    specCtx.moveTo(firstX, firstY);
    for (let i = 0; i < NUM_BARS - 1; i++) {
      const x1 = padX + i * slotW + barOffset + barW * 0.5;
      const y1 = baselineY - Math.max(4, barHeights[i] * maxBarH * 0.92);
      const x2 = padX + (i + 1) * slotW + barOffset + barW * 0.5;
      const y2 = baselineY - Math.max(4, barHeights[i + 1] * maxBarH * 0.92);
      specCtx.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
    }
    specCtx.lineTo(lastX, lastY);
    specCtx.strokeStyle = `rgba(37, 99, 235, ${(0.20 + 0.08 * liveBlend).toFixed(3)})`;
    specCtx.lineWidth = 1.5;
    specCtx.stroke();

    specCtx.fillStyle = '#E2E8F0';
    specCtx.fillRect(padX, baselineY, usableW, 1);

    const activeAlpha = 0.22 + 0.78 * liveBlend;
    const barGrad = specCtx.createLinearGradient(0, baselineY - maxBarH, 0, baselineY);
    barGrad.addColorStop(0.0, `rgba(96, 165, 250, ${activeAlpha.toFixed(3)})`);
    barGrad.addColorStop(0.45, `rgba(37, 99, 235, ${activeAlpha.toFixed(3)})`);
    barGrad.addColorStop(1.0, `rgba(29, 78, 216, ${activeAlpha.toFixed(3)})`);

    const reflGrad = specCtx.createLinearGradient(0, baselineY, 0, sh);
    reflGrad.addColorStop(0.0, `rgba(37, 99, 235, ${(0.14 * (0.4 + 0.6 * liveBlend)).toFixed(3)})`);
    reflGrad.addColorStop(1.0, 'rgba(37, 99, 235, 0.0)');

    for (let i = 0; i < NUM_BARS; i++) {
      const x = padX + i * slotW + barOffset;
      const val = barHeights[i];
      const hBar = Math.max(3, val * maxBarH);
      const yBar = baselineY - hBar;

      specCtx.fillStyle = barGrad;
      drawRoundedRect(specCtx, x, yBar, barW, hBar, barW * 0.5);

      const hRefl = Math.min(reflMaxH, hBar * 0.30);
      if (hRefl > 1) {
        specCtx.fillStyle = reflGrad;
        drawRoundedRect(specCtx, x, baselineY + 2, barW, hRefl, barW * 0.5);
      }

      if (liveBlend > 0.05 && peakCaps[i] > 0.05) {
        const capY = baselineY - Math.max(3, peakCaps[i] * maxBarH) - 4.5;
        specCtx.fillStyle = `rgba(29, 78, 216, ${(0.85 * liveBlend).toFixed(3)})`;
        drawRoundedRect(specCtx, x, capY, barW, 2.4, 1.2);
      }
    }

    // --- B. Integrated Scrubbable Waveform Timeline (Cached Offscreen Blit) ---
    const ww = waveCssW;
    const wh = waveCssH;
    waveCtx.clearRect(0, 0, ww, wh);

    if (waveformPeaks && decodedBuffer) {
      const progress = Math.max(0, Math.min(1, state.currentSample / Math.max(1, decodedBuffer.length)));
      const playX = progress * ww;
      waveCtx.drawImage(waveGrayCanvas, 0, 0, ww, wh);
      if (playX > 0.5) {
        waveCtx.save();
        waveCtx.beginPath();
        waveCtx.rect(0, 0, playX, wh);
        waveCtx.clip();
        waveCtx.drawImage(waveBlueCanvas, 0, 0, ww, wh);
        waveCtx.restore();
      }
      waveCtx.fillStyle = '#1D4ED8';
      waveCtx.fillRect(playX - 1, 0, 2, wh);
    }

    // --- C. Effective Time Readout (adjusted by speed) ---
    if (decodedBuffer) {
      const curSec = (state.currentSample / decodedBuffer.sampleRate);
      const totSec = decodedBuffer.duration;
      el.timeCurrent.textContent = formatTime(curSec);
      el.timeTotal.textContent = formatTime(totSec);
    }

    // --- D. Stereo Peak, LUFS & Combined Master GR Meter (Compositor Transform Only) ---
    if (state.isPlaying) {
      const pL = liveMeter.peakL || 0;
      const pR = liveMeter.peakR || 0;
      const compGr = masterCompNode ? Math.min(0, masterCompNode.reduction || 0) : 0;
      const limGr = liveMeter.grDb || 0;
      const totalGr = compGr + limGr;

      el.meterL.style.transform = `scaleX(${Math.min(1, Math.max(0, pL)).toFixed(4)})`;
      el.meterR.style.transform = `scaleX(${Math.min(1, Math.max(0, pR)).toFixed(4)})`;
      el.meterGrBar.style.transform = `scaleX(${Math.min(1, Math.abs(totalGr) / 12).toFixed(4)})`;

      const maxP = Math.max(pL, pR);
      const db = maxP > 0.00001 ? 20 * Math.log10(maxP) : -Infinity;
      el.meterDb.textContent = isFinite(db) ? `${db.toFixed(1)} dBFS` : '-∞ dBFS';
      el.meterGr.textContent = `GR ${totalGr.toFixed(1)} dB`;
      if (el.meterLufs) {
        const lufs = liveMeter.shortTermLufs;
        el.meterLufs.textContent = isFinite(lufs) ? `${lufs.toFixed(1)} LUFS` : '-∞ LUFS';
      }
    } else {
      el.meterL.style.transform = 'scaleX(0)';
      el.meterR.style.transform = 'scaleX(0)';
      el.meterGrBar.style.transform = 'scaleX(0)';
      el.meterDb.textContent = '-∞ dBFS';
      el.meterGr.textContent = 'GR 0.0 dB';
      if (el.meterLufs) el.meterLufs.textContent = '-∞ LUFS';
    }
  }

  // =========================================================================
  // 10. PRO MASTERING EXPORTER (24-BIT / 16-BIT TPDF WAV, 320K MP3, STEMS & LUFS)
  // =========================================================================
  function writeWavHeader(view, n, sampleRate, bitsPerSample) {
    const bytesPerSample = bitsPerSample >> 3;
    const blockAlign = 2 * bytesPerSample;
    const dataSize = n * blockAlign;
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);
  }

  function encodeWav16TPDF(left, right, sampleRate) {
    const n = left.length;
    const buf = new ArrayBuffer(44 + n * 4);
    const view = new DataView(buf);
    writeWavHeader(view, n, sampleRate, 16);
    let off = 44;
    for (let i = 0; i < n; i++) {
      const dL = (Math.random() - Math.random()) / 32768.0;
      const dR = (Math.random() - Math.random()) / 32768.0;
      const sL = Math.max(-1, Math.min(1, left[i] + dL));
      const sR = Math.max(-1, Math.min(1, right[i] + dR));
      view.setInt16(off, sL < 0 ? Math.round(sL * 32768) : Math.round(sL * 32767), true);
      view.setInt16(off + 2, sR < 0 ? Math.round(sR * 32768) : Math.round(sR * 32767), true);
      off += 4;
    }
    return new Blob([buf], { type: 'audio/wav' });
  }


  async function renderProcessedBuffers(onProgress) {
    const sr = decodedBuffer.sampleRate;
    const effBass = Math.max(0, Math.min(100, state.bass)) / 100.0;
    const reverbMix = state.reverb / 100.0;
    const smoothAmt = state.hfSmooth / 100.0;
    const volGain = volumeToGain(state.volume);
    const subDriveGain = 1.25 * Math.pow(effBass, 0.88);
    const mudCutDb = -2.5 * effBass;

    const tailSec = reverbMix > 0.001 ? 4.0 : 0.15;
    const totalFrames = Math.ceil((decodedBuffer.duration + tailSec) * sr);

    const srcL = decodedBuffer.getChannelData(0);
    const srcR = decodedBuffer.numberOfChannels > 1 ? decodedBuffer.getChannelData(1) : srcL;

    const player = new SimplePlayerCore(sr);
    player.loadBuffers(srcL, srcR);
    player.loop = false;
    player.playing = true;
    player.fadeGain = 1.0;

    const mainHpf = new BiquadDF2T('highpass', 24.0, 0.707, 0.0, sr);
    const mainMud = new BiquadDF2T('peaking', 260.0, 1.4, mudCutDb, sr);
    const bassCore = new AiryBassAddonCore(sr);
    bassCore.amtSmooth = effBass;

    const subLp1 = new BiquadDF2T('lowpass', 95.0, 0.707, 0.0, sr);
    const subLp2 = new BiquadDF2T('lowpass', 95.0, 0.707, 0.0, sr);
    const subSynth = new VelvetSubSynthCore(sr);
    subSynth.amtSmooth = effBass;
    const subComp = new SoftKneeCompressorCore(sr, -24.0, 12.0, 4.0, 0.015, 0.08);

    const reverb = new Dattorro3DLoFiCore(sr);
    reverb.setProfile('lofi');
    reverb.mixSmooth = reverbMix;

    const hfSmooth = new HighFreqSmoothnessCore(sr);
    hfSmooth.amtSmooth = smoothAmt;
    hfSmooth.revSmooth = reverbMix;

    const masterComp = new SoftKneeCompressorCore(sr, -1.5, 0.0, 20.0, 0.001, 0.05);
    const limiter = new LookaheadLimiterCore(sr, 0.985);
    limiter.volSmooth = 1.0;

    const latencyPad = limiter.lookahead;
    const renderTotal = totalFrames + latencyPad;
    const outL = new Float32Array(totalFrames);
    const outR = new Float32Array(totalFrames);

    const blockSize = 1024;
    const mk = () => [new Float32Array(blockSize), new Float32Array(blockSize)];
    const [stL, stR] = mk(), [mnL, mnR] = mk(), [bsL, bsR] = mk();
    const [sbL, sbR] = mk(), [ssL, ssR] = mk(), [scL, scR] = mk();
    const [rvL, rvR] = mk(), [hfL, hfR] = mk(), [mcL, mcR] = mk(), [lmL, lmR] = mk();

    let processed = 0;
    let chunkCounter = 0;

    while (processed < renderTotal) {
      const count = Math.min(blockSize, renderTotal - processed);
      const sub = (a) => (count === blockSize ? a : a.subarray(0, count));
      const dL = sub(stL), dR = sub(stR);
      const mL = sub(mnL), mR = sub(mnR), bL = sub(bsL), bR = sub(bsR);
      const pL = sub(sbL), pR = sub(sbR), yL = sub(ssL), yR = sub(ssR);
      const cL = sub(scL), cR = sub(scR), rL = sub(rvL), rR = sub(rvR);
      const hL = sub(hfL), hR = sub(hfR), kL = sub(mcL), kR = sub(mcR), lL = sub(lmL), lR = sub(lmR);

      player.renderBlock(dL, dR);

      for (let i = 0; i < count; i++) {
        mL[i] = mainMud.procL(mainHpf.procL(dL[i]));
        mR[i] = mainMud.procR(mainHpf.procR(dR[i]));
      }
      bassCore.processBlock(mL, mR, bL, bR, effBass);

      if (effBass > 0.0005) {
        for (let i = 0; i < count; i++) {
          pL[i] = subLp2.procL(subLp1.procL(dL[i]));
          pR[i] = subLp2.procR(subLp1.procR(dR[i]));
        }
        subSynth.processBlock(pL, pR, yL, yR, effBass);
        subComp.processBlock(yL, yR, cL, cR);
        for (let i = 0; i < count; i++) {
          bL[i] += cL[i] * subDriveGain;
          bR[i] += cR[i] * subDriveGain;
        }
      }

      reverb.processBlock(bL, bR, rL, rR, reverbMix, 0.35, 26, null, null);
      hfSmooth.processBlock(rL, rR, hL, hR, smoothAmt, reverbMix);

      const gStage5 = volGain * 2.0;
      for (let i = 0; i < count; i++) {
        hL[i] = softBusGuardSample(hL[i] * gStage5);
        hR[i] = softBusGuardSample(hR[i] * gStage5);
      }
      masterComp.processBlock(hL, hR, kL, kR);
      limiter.processBlock(kL, kR, lL, lR, 1.0, 0.95);

      for (let i = 0; i < count; i++) {
        const outIdx = (processed + i) - latencyPad;
        if (outIdx >= 0 && outIdx < totalFrames) {
          outL[outIdx] = lL[i] * 0.95;
          outR[outIdx] = lR[i] * 0.95;
        }
      }

      processed += count;
      chunkCounter++;
      if (chunkCounter % 16 === 0 && onProgress) {
        onProgress(Math.min(92, Math.round((processed / renderTotal) * 92)));
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    return { left: outL, right: outR, sampleRate: sr };
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportStudioWav() {
    if (!decodedBuffer) return;
    isExporting = true;
    el.btnExport.disabled = true;
    if (el.exportOptionsPanel) el.exportOptionsPanel.hidden = true;
    if (el.btnExportOptions) el.btnExportOptions.setAttribute('aria-expanded', 'false');
    el.exportBtnLabel.textContent = 'Rendering...';
    el.exportProgress.classList.add('visible');
    el.exportStatus.textContent = 'Rendering Studio Master...';
    el.exportPct.textContent = '0%';
    el.exportBar.style.width = '0%';

    try {
      const rendered = await renderProcessedBuffers((pct) => {
        el.exportBar.style.width = `${pct}%`;
        el.exportPct.textContent = `${pct}%`;
      });

      el.exportStatus.textContent = 'Encoding 16-bit TPDF WAV...';
      el.exportBar.style.width = '96%';
      el.exportPct.textContent = '96%';

      const blob = encodeWav16TPDF(rendered.left, rendered.right, rendered.sampleRate);
      const base = (state.trackName || 'track').replace(/\.[^/.]+$/, '').replace(/[^\w\- ]+/g, '') || 'track';
      triggerBlobDownload(blob, `${base}_InfiniteAudioLabs_Master.wav`);

      el.exportBar.style.width = '100%';
      el.exportPct.textContent = '100%';
      el.exportStatus.textContent = 'Export Complete!';
      showToast('Exported 16-bit Studio WAV!');
      setTimeout(() => el.exportProgress.classList.remove('visible'), 2000);
    } catch (err) {
      console.error(err);
      showToast('Export failed. Please try again.', true);
    } finally {
      isExporting = false;
      el.btnExport.disabled = !decodedBuffer;
      el.exportBtnLabel.textContent = 'Export Studio WAV';
    }
  }

  // =========================================================================
  // 11. UI SYNC & EVENT LISTENERS
  // =========================================================================
  function updatePlayUI() {
    el.iconPlay.style.display = state.isPlaying ? 'none' : 'block';
    el.iconPause.style.display = state.isPlaying ? 'block' : 'none';
  }

  function syncUI() {
    el.sliderReverb.value = state.reverb;
    el.sliderReverb.style.setProperty('--val-p', (state.reverb / 100).toFixed(6));
    el.valReverb.textContent = `${state.reverb}%`;

    el.sliderBass.value = state.bass;
    el.sliderBass.style.setProperty('--val-p', (state.bass / 100).toFixed(6));
    el.valBass.textContent = `+${state.bass}%`;

    el.sliderSmooth.value = state.hfSmooth;
    el.sliderSmooth.style.setProperty('--val-p', (state.hfSmooth / 100).toFixed(6));
    el.valSmooth.textContent = `${state.hfSmooth}%`;

    el.sliderVolume.value = state.volume;
    el.sliderVolume.style.setProperty('--val-p', (state.volume / 150).toFixed(6));
    el.valVolume.textContent = `${state.volume}%`;

    el.btnLoop.textContent = `Loop: ${state.loop ? 'On' : 'Off'}`;
    el.btnLoop.classList.toggle('btn-active', state.loop);

    applyDSP();
    saveTabUiState(true);
  }

  // Upload & Drag-Drop
  const openPicker = () => el.fileInput.click();
  el.dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openPicker();
  });
  el.btnBrowse.addEventListener('click', openPicker);
  el.btnChangeTrack.addEventListener('click', openPicker);
  el.btnChangeHeader.addEventListener('click', openPicker);
  el.fileInput.addEventListener('change', (e) => {
    if (e.target.files?.[0]) handleFileUpload(e.target.files[0]);
  });

  ['dragenter', 'dragover'].forEach(ev => el.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    el.dropzone.classList.add('drag-over');
  }));
  ['dragleave', 'drop'].forEach(ev => el.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    el.dropzone.classList.remove('drag-over');
  }));
  el.dropzone.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) handleFileUpload(f);
  });

  // Transport
  el.btnPlay.addEventListener('click', () => {
    if (!state.hasTrack) return;
    if (state.isPlaying) pausePlayback();
    else startPlayback(state.currentSample);
  });
  el.btnSkipBack.addEventListener('click', () => skipBySeconds(-5));
  el.btnSkipFwd.addEventListener('click', () => skipBySeconds(5));
  el.btnLoop.addEventListener('click', () => {
    state.loop = !state.loop;
    if (fbSource) fbSource.loop = state.loop;
    syncUI();
  });
  el.btnExport.addEventListener('click', exportStudioWav);

  if (el.btnExportOptions && el.exportOptionsPanel) {
    el.btnExportOptions.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = el.exportOptionsPanel.hidden;
      el.exportOptionsPanel.hidden = !willOpen;
      el.btnExportOptions.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
    document.addEventListener('click', (e) => {
      if (!el.exportOptionsPanel.hidden && !e.target.closest('.export-action-group')) {
        el.exportOptionsPanel.hidden = true;
        el.btnExportOptions.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // Waveform Seeking (Click + Drag)
  function scrubFromClientX(clientX) {
    if (!decodedBuffer) return;
    const rect = el.waveCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seekToFraction(frac);
  }

  el.waveCanvas.addEventListener('mousedown', (e) => {
    if (!decodedBuffer) return;
    isScrubbing = true;
    scrubFromClientX(e.clientX);
  });
  window.addEventListener('mousemove', (e) => {
    if (isScrubbing) scrubFromClientX(e.clientX);
  });
  window.addEventListener('mouseup', () => { isScrubbing = false; });

  el.waveCanvas.addEventListener('mousemove', (e) => {
    if (!decodedBuffer) return;
    const rect = el.waveCanvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    el.hoverTime.textContent = formatTime((x / rect.width) * decodedBuffer.duration);
    el.hoverTime.style.left = `${x}px`;
    el.hoverTime.style.display = 'block';
  });
  el.waveCanvas.addEventListener('mouseleave', () => { el.hoverTime.style.display = 'none'; });

  el.waveCanvas.addEventListener('touchstart', (e) => {
    if (!decodedBuffer || !e.touches[0]) return;
    isScrubbing = true;
    scrubFromClientX(e.touches[0].clientX);
  }, { passive: true });
  el.waveCanvas.addEventListener('touchmove', (e) => {
    if (isScrubbing && e.touches[0]) scrubFromClientX(e.touches[0].clientX);
  }, { passive: true });
  el.waveCanvas.addEventListener('touchend', () => { isScrubbing = false; });

  // Working Studio Controls
  el.sliderReverb.addEventListener('input', (e) => { state.reverb = parseInt(e.target.value, 10); syncUI(); });
  el.sliderReverb.addEventListener('dblclick', () => { state.reverb = 0; syncUI(); });

  el.sliderBass.addEventListener('input', (e) => { setBassBoost(parseInt(e.target.value, 10)); });
  el.sliderBass.addEventListener('dblclick', () => { setBassBoost(0); });

  el.sliderSmooth.addEventListener('input', (e) => { state.hfSmooth = parseInt(e.target.value, 10); syncUI(); });
  el.sliderSmooth.addEventListener('dblclick', () => { state.hfSmooth = 0; syncUI(); });

  el.sliderVolume.addEventListener('input', (e) => { state.volume = parseInt(e.target.value, 10); syncUI(); });
  el.sliderVolume.addEventListener('dblclick', () => { state.volume = 100; syncUI(); });

  // Clickable scale ticks on working sliders
  document.querySelectorAll('.scale-tick[data-target]').forEach(tick => {
    tick.addEventListener('click', () => {
      const target = tick.dataset.target;
      const val = parseFloat(tick.dataset.value);
      if (target === 'reverb') state.reverb = val;
      else if (target === 'bass') { setBassBoost(val); return; }
      else if (target === 'smooth') state.hfSmooth = val;
      else if (target === 'volume') state.volume = val;
      syncUI();
    });
  });

  function resetAllControls() {
    applyDefaultControls();
    syncUI();
    showToast('All controls reset.');
  }

  el.btnReset.addEventListener('click', resetAllControls);
  if (el.btnPresetDefault) {
    el.btnPresetDefault.addEventListener('click', resetAllControls);
  }

  // Pro Feature Lock Modal Interactions
  document.addEventListener('click', (e) => {
    const proEl = e.target.closest('[data-pro-feature]');
    if (!proEl) return;
    e.preventDefault();
    e.stopPropagation();
    openProModal(proEl.dataset.proFeature);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.proModal && !el.proModal.hidden) {
      closeProModal();
      return;
    }
    const proEl = document.activeElement?.closest?.('[data-pro-feature]');
    if (proEl && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openProModal(proEl.dataset.proFeature);
    }
  });

  if (el.proModal) {
    el.proModal.addEventListener('click', (e) => {
      if (e.target === el.proModal) closeProModal();
    });
  }
  if (el.proModalClose) el.proModalClose.addEventListener('click', closeProModal);
  if (el.proModalDismiss) el.proModalDismiss.addEventListener('click', closeProModal);

  window.addEventListener('keydown', (e) => {
    if (el.proModal && !el.proModal.hidden) return;
    if (['INPUT', 'BUTTON'].includes(document.activeElement.tagName)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (state.hasTrack) el.btnPlay.click();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveTabUiState(true);
    } else if (document.visibilityState === 'visible') {
      if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().then(() => {
          if (state.isPlaying && audioCtx.state !== 'running') {
            state.isPlaying = false;
            updatePlayUI();
          }
        }).catch(() => {
          if (state.isPlaying) {
            state.isPlaying = false;
            updatePlayUI();
          }
        });
      }
      if (state.hasTrack) {
        updatePlayUI();
        resizeCanvases();
      }
    }
  });
  window.addEventListener('pagehide', () => saveTabUiState(true));
  ['pointerdown', 'keydown'].forEach((ev) => {
    window.addEventListener(ev, () => {
      if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().catch(() => {});
      }
    }, { passive: true });
  });

  window.addEventListener('resize', resizeCanvases);
  window.onload = () => {
    resizeCanvases();
    syncUI();
    restoreTabSessionIfActive();
    requestAnimationFrame(renderLoop);
  };
})();
