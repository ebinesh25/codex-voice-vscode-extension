#!/home/positron/.local/share/uv/tools/hns/bin/python
from __future__ import annotations

import argparse
import contextlib
import math
import os
import sys
import tempfile
import time
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import numpy as np
import sounddevice as sd

from hns.cli import WhisperTranscriber


SAMPLE_RATE = 16000
CHANNELS = 1
BLOCK_DURATION_MS = 100


@dataclass
class RecordingConfig:
    silence_ms: int
    max_duration_ms: int
    min_speech_ms: int
    rms_threshold: float
    sample_rate: int = SAMPLE_RATE
    channels: int = CHANNELS
    block_duration_ms: int = BLOCK_DURATION_MS


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Capture voice input and print transcript to stdout.")
    parser.add_argument("--silence-ms", type=int, default=700)
    parser.add_argument("--max-duration-ms", type=int, default=30000)
    parser.add_argument("--min-speech-ms", type=int, default=250)
    parser.add_argument("--rms-threshold", type=float, default=0.015)
    parser.add_argument("--language", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--stop-file", default="")
    return parser.parse_args()


def ensure_input_device() -> None:
    try:
        default_input = sd.query_devices(kind="input")
    except Exception as exc:  # pragma: no cover - depends on local audio stack
        raise RuntimeError(f"failed to access audio devices: {exc}") from exc

    if default_input is None:
        raise RuntimeError("no audio input device found")


def record_until_silence(config: RecordingConfig, stop_file: Optional[Path] = None) -> Path:
    ensure_input_device()

    block_frames = int(config.sample_rate * config.block_duration_ms / 1000)
    silence_blocks_required = max(1, math.ceil(config.silence_ms / config.block_duration_ms))
    min_speech_blocks = max(1, math.ceil(config.min_speech_ms / config.block_duration_ms))
    max_blocks = max(1, math.ceil(config.max_duration_ms / config.block_duration_ms))

    recorded_blocks: list[np.ndarray] = []
    speaking_started = False
    speech_blocks = 0
    trailing_silence_blocks = 0

    log("Listening... Speak now.")
    stream = sd.InputStream(
        samplerate=config.sample_rate,
        channels=config.channels,
        dtype=np.float32,
        blocksize=block_frames,
    )

    try:
        with stream:
            for _ in range(max_blocks):
                data, overflowed = stream.read(block_frames)
                if overflowed:
                    log("Audio input overflow detected.")

                chunk = np.asarray(data, dtype=np.float32).copy()
                recorded_blocks.append(chunk)

                rms = float(np.sqrt(np.mean(np.square(chunk)))) if chunk.size else 0.0
                is_speech = rms >= config.rms_threshold

                if is_speech:
                    speaking_started = True
                    speech_blocks += 1
                    trailing_silence_blocks = 0
                elif speaking_started:
                    trailing_silence_blocks += 1
                    if speech_blocks >= min_speech_blocks and trailing_silence_blocks >= silence_blocks_required:
                        break

                if stop_file and stop_file.exists():
                    log("Manual stop requested.")
                    break
    except Exception as exc:  # pragma: no cover - depends on local audio stack
        raise RuntimeError(f"failed while recording: {exc}") from exc

    if speech_blocks == 0:
        raise RuntimeError("no speech detected")

    audio = np.concatenate(recorded_blocks, axis=0)
    return write_wav(audio, config.sample_rate, config.channels)


def write_wav(audio: np.ndarray, sample_rate: int, channels: int) -> Path:
    pcm = np.clip(audio, -1.0, 1.0)
    pcm = (pcm * 32767).astype(np.int16)

    fd, wav_path = tempfile.mkstemp(prefix="codex-voice-", suffix=".wav")
    os.close(fd)
    path = Path(wav_path)

    with contextlib.closing(wave.open(str(path), "wb")) as wave_file:
        wave_file.setnchannels(channels)
        wave_file.setsampwidth(2)
        wave_file.setframerate(sample_rate)
        wave_file.writeframes(pcm.tobytes())

    return path


def transcribe(audio_path: Path, model: Optional[str], language: Optional[str]) -> str:
    model_name = model or None
    language_name = language or None
    log("Transcribing...")
    transcriber = WhisperTranscriber(model_name=model_name, language=language_name)
    transcript, _ = transcriber.transcribe(audio_path, show_progress=False)
    cleaned = " ".join(part for part in transcript.splitlines() if part.strip()).strip()
    if not cleaned:
        raise RuntimeError("empty transcript")
    return cleaned


def main() -> int:
    args = parse_args()
    config = RecordingConfig(
        silence_ms=args.silence_ms,
        max_duration_ms=args.max_duration_ms,
        min_speech_ms=args.min_speech_ms,
        rms_threshold=args.rms_threshold,
    )

    audio_path: Optional[Path] = None
    start_time = time.time()

    try:
        stop_file = Path(args.stop_file) if args.stop_file else None
        audio_path = record_until_silence(config, stop_file=stop_file)
        transcript = transcribe(audio_path, args.model, args.language)
        print(transcript, end="", flush=True)
        log(f"Done in {time.time() - start_time:.1f}s.")
        return 0
    except Exception as exc:
        log(f"ERROR: {exc}")
        return 1
    finally:
        if audio_path and audio_path.exists():
            with contextlib.suppress(OSError):
                audio_path.unlink()


if __name__ == "__main__":
    raise SystemExit(main())
