import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { encodePng, decodePng, buildContactSheetPng } from './contactSheet.js';
import { decodeWavBuffer, analyzeDecodedAudio, analyzeAudioFile } from './audioAnalyzer.js';
import {
  generateExecuteExtendscript,
  generateBatchCommands,
  generateSetKeyframesBatch,
  generateDeleteKeyframes,
  generateSetPropertyValue,
  generateGetKeyframes,
  generateCreatePath
} from './scriptGenerator.js';

function createSyntheticBeatWav(bpm: number, durationSec: number, sampleRate = 22050): Buffer {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const pcm = Buffer.alloc(totalSamples * 2);
  const beatInterval = 60 / bpm;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const phaseInBeat = t % beatInterval;
    let sample = 0;
    // Crisp kick + click transient in the first 70ms of each beat
    if (phaseInBeat < 0.07) {
      const env = Math.exp(-phaseInBeat * 45);
      const lowKick = Math.sin(2 * Math.PI * 65 * phaseInBeat) * 0.75;
      const highClick = Math.sin(2 * Math.PI * 2400 * phaseInBeat) * Math.exp(-phaseInBeat * 180) * 0.35;
      sample = (lowKick + highClick) * env;
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

describe('Contact sheet PNG codec and grid stitcher', () => {
  it('encodes, decodes, and stitches multi-frame contact sheets with HUD badges and cleans up temp frames', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-mcp-cs-test-'));
    try {
      const w = 160;
      const h = 90;
      const framePaths: string[] = [];

      for (let f = 0; f < 4; f++) {
        const rgba = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i++) {
          rgba[i * 4] = (f * 60) & 0xff;
          rgba[i * 4 + 1] = 120;
          rgba[i * 4 + 2] = 220;
          rgba[i * 4 + 3] = 255;
        }
        const png = encodePng(w, h, rgba);
        const decoded = decodePng(png);
        assert.equal(decoded.width, w);
        assert.equal(decoded.height, h);
        assert.equal(decoded.data[0], (f * 60) & 0xff);

        const fp = path.join(tmpDir, `raw_${f}.png`);
        fs.writeFileSync(fp, png);
        framePaths.push(fp);
      }

      const sheet = buildContactSheetPng(
        {
          compId: 1,
          compName: 'Test Comp',
          compWidth: 1920,
          compHeight: 1080,
          frameRate: 30,
          outputDir: tmpDir,
          frames: framePaths.map((p, idx) => ({
            index: idx,
            time: idx * 0.5,
            frame: idx * 15,
            path: p
          }))
        },
        { columns: 2, tileWidth: 240, fileName: 'sheet_out.png' }
      );

      assert.ok(fs.existsSync(sheet.contactSheetPath));
      assert.equal(sheet.columns, 2);
      assert.equal(sheet.rows, 2);
      // Temp frame files must be cleaned up automatically
      for (const fp of framePaths) {
        assert.equal(fs.existsSync(fp), false);
      }

      const stitchedDecoded = decodePng(fs.readFileSync(sheet.contactSheetPath));
      assert.equal(stitchedDecoded.width, sheet.width);
      assert.equal(stitchedDecoded.height, sheet.height);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Audio beat & transient analyzer', () => {
  it('accurately detects 120 BPM kicks and maps timestamps through layer startTime and stretch', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-mcp-wav-test-'));
    try {
      const wavBuf = createSyntheticBeatWav(120, 4.0);
      const decoded = decodeWavBuffer(wavBuf);
      assert.equal(decoded.sampleRate, 22050);
      assert.ok(Math.abs(decoded.durationSec - 4.0) < 0.01);

      const direct = analyzeDecodedAudio(decoded, { audioPath: 'memory.wav', layerStartTime: 0, stretch: 100 });
      assert.ok(direct.estimatedBpm !== null && Math.abs(direct.estimatedBpm - 120) <= 3, `Expected ~120 BPM, got ${direct.estimatedBpm}`);
      assert.ok(direct.peakCount >= 7, `Expected >= 7 beats in 4s at 120 BPM, got ${direct.peakCount}`);
      // Check second beat is near 0.5s and third near 1.0s
      assert.ok(direct.peaks.some(p => Math.abs(p.compTime - 0.5) <= 0.03));
      assert.ok(direct.peaks.some(p => Math.abs(p.compTime - 1.0) <= 0.03));

      // Verify file loader + layer timeline offset (layerStartTime = 1.25s)
      const wavPath = path.join(tmpDir, 'beat.wav');
      fs.writeFileSync(wavPath, wavBuf);
      const shifted = analyzeAudioFile({
        audioPath: wavPath,
        layerName: 'DrumLoop.wav',
        layerStartTime: 1.25,
        inPoint: 1.25,
        outPoint: 5.25,
        stretch: 100
      });
      assert.ok(shifted.peaks.some(p => Math.abs(p.compTime - 1.75) <= 0.03));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Advanced script & batch generators', () => {
  it('supports both top-level return and expression scripts in generateExecuteExtendscript, and rejects invalid syntax', () => {
    const mockApp = {
      beginUndoGroup() {},
      endUndoGroup() {},
      project: { numItems: 7 }
    };

    const s1 = generateExecuteExtendscript({ script: 'return { count: app.project.numItems * 2 };' });
    const r1 = vm.runInNewContext(s1, { app: mockApp });
    assert.equal(r1.result.count, 14);

    const s2 = generateExecuteExtendscript({ script: '10 + 32' });
    const r2 = vm.runInNewContext(s2, { app: mockApp });
    assert.equal(r2.result, 42);

    assert.throws(() => generateExecuteExtendscript({ script: 'function broken( {' }), /syntax error/i);
  });

  it('rejects nested batch_commands and executes multi-step operations with stopOnError control', () => {
    assert.throws(
      () => generateBatchCommands({ operations: [{ tool: 'batch_commands', args: {} }] }),
      /Nested batch_commands/
    );

    const batchScript = generateBatchCommands({
      operations: [
        { tool: 'execute_extendscript', args: { script: 'return "step1_ok";' } },
        { tool: 'execute_extendscript', args: { script: 'return "step2_ok";' } }
      ]
    });
    const out = vm.runInNewContext(batchScript, { app: {} });
    assert.equal(out.completedCount, 2);
    assert.equal(out.failedCount, 0);
    assert.equal(out.results[0].data.result, 'step1_ok');
    assert.equal(out.results[1].data.result, 'step2_ok');

    // Verify stopOnError: true aborts subsequent steps when a step throws
    const abortScript = generateBatchCommands({
      stopOnError: true,
      operations: [
        { tool: 'execute_extendscript', args: { script: 'throw new Error("boom");' } },
        { tool: 'execute_extendscript', args: { script: 'return "should_not_run";' } }
      ]
    });
    const abortOut = vm.runInNewContext(abortScript, { app: {} });
    assert.equal(abortOut.failedCount, 1);
    assert.equal(abortOut.completedCount, 0);
    assert.equal(abortOut.aborted, true);
    assert.equal(abortOut.results.length, 1);
  });

  it('authors spatial-linear and multi-dimensional temporal ease keyframes cleanly and supports deletion + static property writes', () => {
    // Spatial 2D Position in AE has 1-element temporal ease arrays even though value has 2 elements!
    const posKeys: any[] = [];
    const scaleKeys: any[] = [];

    function makeMockProp(matchName: string, isSpatial: boolean, easeDims: number, store: any[]) {
      return {
        matchName,
        canVaryOverTime: true,
        isSpatial,
        dimensionsSeparated: false,
        value: isSpatial ? [960, 540] : [100, 100, 100],
        get numKeys() { return store.length; },
        addKey(t: number) {
          store.push({
            time: t,
            value: null,
            inInterp: 'LINEAR',
            outInterp: 'LINEAR',
            inEase: Array.from({ length: easeDims }, () => ({ speed: 0, influence: 33.333 })),
            outEase: Array.from({ length: easeDims }, () => ({ speed: 0, influence: 33.333 })),
            spatialIn: [10, 10],
            spatialOut: [-10, -10],
            autoBezier: true,
            continuous: true,
            roving: false
          });
          store.sort((a, b) => a.time - b.time);
          return store.findIndex(k => k.time === t) + 1;
        },
        removeKey(idx: number) { store.splice(idx - 1, 1); },
        nearestKeyIndex(t: number) {
          let best = 0;
          for (let i = 1; i < store.length; i++) {
            if (Math.abs(store[i].time - t) < Math.abs(store[best].time - t)) best = i;
          }
          return best + 1;
        },
        keyTime(idx: number) { return store[idx - 1].time; },
        keyValue(idx: number) { return store[idx - 1].value; },
        setValue(v: any) { this.value = v; },
        setValueAtTime(_t: number, v: any) { this.value = v; },
        setValueAtKey(idx: number, v: any) { store[idx - 1].value = v; },
        keyInInterpolationType(idx: number) { return store[idx - 1].inInterp; },
        keyOutInterpolationType(idx: number) { return store[idx - 1].outInterp; },
        setInterpolationTypeAtKey(idx: number, iT: any, oT: any) {
          store[idx - 1].inInterp = iT;
          store[idx - 1].outInterp = oT;
        },
        keyInTemporalEase(idx: number) { return store[idx - 1].inEase; },
        keyOutTemporalEase(idx: number) { return store[idx - 1].outEase; },
        setTemporalEaseAtKey(idx: number, iE: any[], oE: any[]) {
          assert.equal(iE.length, easeDims, `Expected ${easeDims} ease dims for ${matchName}, got ${iE.length}`);
          assert.equal(oE.length, easeDims, `Expected ${easeDims} ease dims for ${matchName}, got ${oE.length}`);
          store[idx - 1].inEase = iE;
          store[idx - 1].outEase = oE;
        },
        keyInSpatialTangent(idx: number) { return store[idx - 1].spatialIn; },
        keyOutSpatialTangent(idx: number) { return store[idx - 1].spatialOut; },
        setSpatialTangentsAtKey(idx: number, iS: number[], oS: number[]) {
          store[idx - 1].spatialIn = iS;
          store[idx - 1].spatialOut = oS;
        },
        keySpatialAutoBezier(idx: number) { return store[idx - 1].autoBezier; },
        setSpatialAutoBezierAtKey(idx: number, v: boolean) { store[idx - 1].autoBezier = v; },
        keySpatialContinuous(idx: number) { return store[idx - 1].continuous; },
        setSpatialContinuousAtKey(idx: number, v: boolean) { store[idx - 1].continuous = v; },
        keyRoving(idx: number) { return store[idx - 1].roving; },
        setRovingAtKey(idx: number, v: boolean) { store[idx - 1].roving = v; }
      };
    }

    const posProp = makeMockProp('ADBE Position', true, 1, posKeys);
    const scaleProp = makeMockProp('ADBE Scale', false, 3, scaleKeys);
    const xfGroup: Record<string, any> = {
      'ADBE Position': posProp,
      'ADBE Scale': scaleProp,
      property(n: string) { return xfGroup[n] || null; }
    };
    const mockLayer = {
      index: 1,
      name: 'Hero',
      property(n: string) { return n === 'ADBE Transform Group' ? xfGroup : null; }
    };
    class CompItemMock {
      name = 'Test';
      time = 0;
      frameDuration = 1 / 30;
      numLayers = 1;
      layer() { return mockLayer; }
    }
    const comp = new CompItemMock();
    const env = {
      CompItem: CompItemMock,
      KeyframeInterpolationType: { LINEAR: 'LINEAR', BEZIER: 'BEZIER', HOLD: 'HOLD' },
      KeyframeEase: function (this: any, speed: number, influence: number) {
        this.speed = speed;
        this.influence = influence;
      },
      app: {
        beginUndoGroup() {},
        endUndoGroup() {},
        project: { activeItem: comp, numItems: 1, item: () => comp }
      }
    };

    const batchKf = generateSetKeyframesBatch({
      layerIndex: 1,
      tracks: [
        {
          property: 'position',
          spatialLinear: true,
          keyframes: [
            { time: 0, value: [100, 540], outEase: { speed: 0, influence: 85 } },
            { time: 1, value: [960, 540], inEase: { speed: 0, influence: 85 } }
          ]
        },
        {
          property: 'scale',
          keyframes: [
            { time: 0, value: [0, 0, 0], outEase: { speed: 0, influence: 75 } },
            { time: 1, value: [100, 100, 100], inEase: { speed: 0, influence: 75 } }
          ]
        }
      ]
    });
    const batchRes = vm.runInNewContext(batchKf, env);
    assert.equal(batchRes.tracksUpdated, 2);
    // Verify spatial tangents zeroed and autoBezier disabled on Position!
    assert.deepEqual(Array.from(posKeys[0].spatialOut), [0, 0]);
    assert.equal(posKeys[0].autoBezier, false);

    // Verify get_keyframes reads back readable strings & ease arrays
    const readRes = vm.runInNewContext(generateGetKeyframes({ layerIndex: 1, property: 'position' }), env);
    assert.equal(readRes.keyframes[0].outInterpolation, 'BEZIER');
    assert.equal(readRes.keyframes[0].outEase[0].influence, 85);
    assert.equal(readRes.keyframes[0].spatialAutoBezier, false);

    // Verify delete_keyframes
    const delRes = vm.runInNewContext(generateDeleteKeyframes({ layerIndex: 1, property: 'scale', keyframeIndices: [1] }), env);
    assert.equal(delRes.removed, 1);
    assert.equal(delRes.remainingKeys, 1);

    // Verify set_property_value
    vm.runInNewContext(generateSetPropertyValue({ layerIndex: 1, property: 'ADBE Transform Group/ADBE Position', value: [500, 300] }), env);

    // Verify create_path emits lineCap, lineJoin, and dashes cleanly
    const pathScript = generateCreatePath({
      vertices: [[0, 0], [200, 0]],
      closed: false,
      strokeColor: { r: 1, g: 1, b: 1 },
      strokeWidth: 6,
      lineCap: 'round',
      lineJoin: 'round',
      dashes: [20, 12],
      dashOffset: 5
    });
    assert.match(pathScript, /ADBE Vector Stroke Line Cap/);
    assert.match(pathScript, /ADBE Vector Stroke Dashes/);
    assert.match(pathScript, /ADBE Vector Stroke Offset/);
  });
});
