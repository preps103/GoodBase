"""Private Faster-Whisper inference service for GoodSpeech."""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import tempfile
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from .diarization import configured_models, detect_turns, label_transcript

import av
import numpy as np
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from faster_whisper import WhisperModel
from huggingface_hub import snapshot_download

MODEL_ID = "Systran/faster-whisper-small"
MODEL_REVISION = "536b0662742c02347bc0e980a01041f333bce120"
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
MAX_SEGMENTS = 20_000
ALLOWED_SUFFIXES = {".wav", ".mp3", ".m4a", ".mp4", ".ogg", ".webm", ".aac", ".flac"}

model: WhisperModel | None = None
model_path = ""
live_model: WhisperModel | None = None
LIVE_MODEL_ID = "Systran/faster-whisper-tiny"
LIVE_MODEL_REVISION = "d90ca5fe260221311c53c58e660288d3deb8d356"
generation_slots = asyncio.Semaphore(max(1, int(os.getenv("FASTER_WHISPER_CONCURRENCY", "1"))))


def configured_token() -> str:
    token = os.getenv("FASTER_WHISPER_TOKEN", "").strip()
    if len(token) < 32:
        raise RuntimeError("FASTER_WHISPER_TOKEN must contain at least 32 characters")
    return token


def authorize(authorization: str | None) -> None:
    supplied = authorization[7:].strip() if authorization and authorization.startswith("Bearer ") else ""
    if not supplied or not secrets.compare_digest(supplied, configured_token()):
        raise HTTPException(status_code=401, detail="Unauthorized")


def load_model() -> tuple[WhisperModel, str]:
    revision = os.getenv("FASTER_WHISPER_MODEL_REVISION", MODEL_REVISION).strip() or MODEL_REVISION
    cache_root = os.getenv("HF_HOME", "/var/lib/faster-whisper/models")
    snapshot = snapshot_download(repo_id=MODEL_ID, revision=revision, cache_dir=cache_root)
    loaded = WhisperModel(
        snapshot,
        device="cpu",
        compute_type="int8",
        cpu_threads=max(1, int(os.getenv("FASTER_WHISPER_CPU_THREADS", "3"))),
        num_workers=1,
    )
    return loaded, snapshot


@asynccontextmanager
async def lifespan(_: FastAPI):
    global model, model_path, live_model
    configured_token()
    model, model_path = await asyncio.to_thread(load_model)
    def load_live():
        snapshot = snapshot_download(repo_id=LIVE_MODEL_ID, revision=LIVE_MODEL_REVISION, cache_dir=os.getenv("HF_HOME", "/var/lib/faster-whisper/models"))
        return WhisperModel(snapshot, device="cpu", compute_type="int8", cpu_threads=2, num_workers=1)
    live_model = await asyncio.to_thread(load_live)
    yield
    live_model = None
    model = None
    model_path = ""


app = FastAPI(
    title="GoodSpeech Faster-Whisper",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)


@app.get("/health/live")
async def live() -> dict[str, str]:
    return {"status": "live"}


@app.get("/health/ready")
async def ready() -> dict[str, str | bool]:
    if model is None:
        raise HTTPException(status_code=503, detail="Model is loading")
    return {
        "status": "ready",
        "model": MODEL_ID,
        "modelRevision": os.getenv("FASTER_WHISPER_MODEL_REVISION", MODEL_REVISION),
        "computeType": "int8",
        "wordTimestamps": True,
        "vad": True,
        "keytermPrompting": True,
        "stereoSpeakerLabels": True,
    }


async def save_bounded_upload(upload: UploadFile) -> Path:
    suffix = Path(upload.filename or "audio.wav").suffix.lower()
    if suffix not in ALLOWED_SUFFIXES:
        suffix = ".audio"
    descriptor, name = tempfile.mkstemp(prefix="goodspeech-stt-", suffix=suffix)
    os.close(descriptor)
    path = Path(name)
    total = 0
    try:
        with path.open("wb") as output:
            while chunk := await upload.read(1024 * 1024):
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Audio file exceeds the 50 MB limit")
                output.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="Audio file is empty")
        return path
    except Exception:
        path.unlink(missing_ok=True)
        raise
    finally:
        await upload.close()


def transcribe_track(path: Path, language: str | None, speaker: str | None = None, keyterms: list[str] | None = None, realtime: bool = False) -> dict:
    if model is None:
        raise RuntimeError("Faster-Whisper is not ready")
    active_model = live_model if realtime and live_model is not None else model
    segments, info = active_model.transcribe(
        str(path),
        language=language or None,
        beam_size=1 if realtime else 5,
        word_timestamps=not realtime,
        vad_filter=True,
        condition_on_previous_text=True,
        initial_prompt=", ".join(keyterms or []) or None,
    )
    output_segments = []
    transcript_parts = []
    for index, segment in enumerate(segments):
        if index >= MAX_SEGMENTS:
            raise RuntimeError("Transcription produced too many segments")
        clean_text = str(segment.text or "").strip()
        if clean_text:
            transcript_parts.append(clean_text)
        words = [
            {
                "word": str(word.word or "").strip(),
                "start": round(float(word.start or 0), 3),
                "end": round(float(word.end or 0), 3),
                "probability": round(float(word.probability or 0), 5),
                **({"speaker": speaker} if speaker else {}),
            }
            for word in (segment.words or [])
            if str(word.word or "").strip()
        ]
        output_segments.append({
            "id": index,
            "text": clean_text,
            "start": round(float(segment.start or 0), 3),
            "end": round(float(segment.end or 0), 3),
            "words": words,
            **({"speaker": speaker} if speaker else {}),
        })
    return {
        "text": " ".join(transcript_parts).strip(),
        "language": info.language,
        "languageProbability": round(float(info.language_probability or 0), 5),
        "durationSeconds": round(float(info.duration or 0), 3),
        "durationAfterVadSeconds": round(float(getattr(info, "duration_after_vad", 0) or 0), 3),
        "segments": output_segments,
        "model": MODEL_ID,
        "modelRevision": os.getenv("FASTER_WHISPER_MODEL_REVISION", MODEL_REVISION),
    }


def stereo_channel_wavs(path: Path) -> list[Path]:
    with av.open(str(path)) as container:
        stream = next((candidate for candidate in container.streams if candidate.type == "audio"), None)
        if stream is None or int(getattr(stream.codec_context, "channels", 0) or 0) < 2:
            return []
        resampler = av.AudioResampler(format="s16p", layout="stereo", rate=16_000)
        channel_parts: list[list[np.ndarray]] = [[], []]
        for frame in container.decode(stream):
            converted_frames = resampler.resample(frame)
            for converted in converted_frames:
                samples = converted.to_ndarray()
                if samples.ndim == 2 and samples.shape[0] >= 2:
                    channel_parts[0].append(np.asarray(samples[0], dtype="<i2"))
                    channel_parts[1].append(np.asarray(samples[1], dtype="<i2"))
        for converted in resampler.resample(None):
            samples = converted.to_ndarray()
            if samples.ndim == 2 and samples.shape[0] >= 2:
                channel_parts[0].append(np.asarray(samples[0], dtype="<i2"))
                channel_parts[1].append(np.asarray(samples[1], dtype="<i2"))
    if not all(channel_parts):
        return []
    outputs = []
    try:
        for index, parts in enumerate(channel_parts):
            descriptor, name = tempfile.mkstemp(prefix=f"goodspeech-speaker-{index + 1}-", suffix=".wav")
            os.close(descriptor)
            output = Path(name)
            outputs.append(output)
            with wave.open(str(output), "wb") as wav_file:
                wav_file.setnchannels(1)
                wav_file.setsampwidth(2)
                wav_file.setframerate(16_000)
                wav_file.writeframes(np.concatenate(parts).astype("<i2", copy=False).tobytes())
        return outputs
    except Exception:
        for output in outputs:
            output.unlink(missing_ok=True)
        raise


def transcribe_file(path: Path, language: str | None, diarization: str = "none", keyterms: list[str] | None = None, realtime: bool = False) -> dict:
    if diarization == "automatic":
        models = configured_models()
        if models is None:
            raise HTTPException(status_code=503, detail="Automatic speaker detection is unavailable.")
        turns = detect_turns(path, models)
        result = transcribe_track(path, language, keyterms=keyterms)
        return {**label_transcript(result, turns), "keytermsApplied": keyterms or []}
    if diarization != "channels":
        return {**transcribe_track(path, language, keyterms=keyterms, realtime=realtime), "diarization": "none", "speakers": [], "keytermsApplied": keyterms or []}
    channels = stereo_channel_wavs(path)
    if not channels:
        result = transcribe_track(path, language, "Speaker 1", keyterms)
        return {**result, "diarization": "single_channel", "speakers": ["Speaker 1"], "keytermsApplied": keyterms or []}
    try:
        tracks = [transcribe_track(channel, language, f"Speaker {index + 1}", keyterms) for index, channel in enumerate(channels)]
    finally:
        for channel in channels:
            channel.unlink(missing_ok=True)
    segments = sorted(
        [segment for track in tracks for segment in track["segments"]],
        key=lambda segment: (segment["start"], segment.get("speaker", "")),
    )
    for index, segment in enumerate(segments):
        segment["id"] = index
    return {
        "text": " ".join(f'{segment["speaker"]}: {segment["text"]}' for segment in segments if segment["text"]).strip(),
        "language": max(tracks, key=lambda track: track["languageProbability"])["language"],
        "languageProbability": round(sum(track["languageProbability"] for track in tracks) / len(tracks), 5),
        "durationSeconds": max(track["durationSeconds"] for track in tracks),
        "durationAfterVadSeconds": max(track["durationAfterVadSeconds"] for track in tracks),
        "segments": segments,
        "model": MODEL_ID,
        "modelRevision": os.getenv("FASTER_WHISPER_MODEL_REVISION", MODEL_REVISION),
        "diarization": "channels",
        "speakers": ["Speaker 1", "Speaker 2"],
        "keytermsApplied": keyterms or [],
    }


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: Annotated[UploadFile, File()],
    language: Annotated[str, Form()] = "",
    diarization: Annotated[str, Form()] = "none",
    keyterms: Annotated[str, Form()] = "[]",
    realtime: Annotated[bool, Form()] = False,
    authorization: Annotated[str | None, Header()] = None,
) -> dict:
    authorize(authorization)
    normalized_language = language.strip().lower()
    if normalized_language and (len(normalized_language) < 2 or len(normalized_language) > 12 or not normalized_language.replace("-", "").isalpha()):
        raise HTTPException(status_code=422, detail="Language must be an ISO language code")
    normalized_diarization = diarization.strip().lower()
    if normalized_diarization not in {"none", "channels", "automatic"}:
        raise HTTPException(status_code=422, detail="Diarization must be none, automatic, or channels")
    try:
        parsed_keyterms = json.loads(keyterms or "[]")
    except json.JSONDecodeError:
        raise HTTPException(status_code=422, detail="Keyterms must be a JSON array") from None
    if not isinstance(parsed_keyterms, list) or len(parsed_keyterms) > 20:
        raise HTTPException(status_code=422, detail="Up to 20 keyterms are supported")
    normalized_keyterms = []
    for value in parsed_keyterms:
        term = str(value).strip()
        if term and len(term) <= 80 and term not in normalized_keyterms:
            normalized_keyterms.append(term)
    if sum(len(term) for term in normalized_keyterms) > 500:
        raise HTTPException(status_code=422, detail="Keyterms exceed the 500 character limit")
    path = await save_bounded_upload(file)
    try:
        async with generation_slots:
            return await asyncio.to_thread(transcribe_file, path, normalized_language or None, normalized_diarization, normalized_keyterms, realtime)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Transcription failed") from None
    finally:
        path.unlink(missing_ok=True)
