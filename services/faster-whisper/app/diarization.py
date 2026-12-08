"""Speaker turn inference and alignment for managed, recorded transcription."""

from functools import lru_cache
from pathlib import Path
import os


@lru_cache(maxsize=1)
def load_diarizer(segmentation: str, embedding: str):
    import sherpa_onnx

    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=segmentation),
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=embedding),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.9),
    )
    return sherpa_onnx.OfflineSpeakerDiarization(config)


def configured_models() -> tuple[str, str] | None:
    segmentation = os.getenv("FASTER_WHISPER_DIARIZATION_SEGMENTATION", "")
    embedding = os.getenv("FASTER_WHISPER_DIARIZATION_EMBEDDING", "")
    if segmentation and embedding and Path(segmentation).is_file() and Path(embedding).is_file():
        return segmentation, embedding
    return None


def detect_turns(path, models):
    from faster_whisper.audio import decode_audio

    audio = decode_audio(str(path), sampling_rate=16_000)
    diarizer = load_diarizer(*models)
    return [(turn.start, turn.end, turn.speaker) for turn in diarizer.process(audio).sort_by_start_time()]


def label_transcript(result: dict, turns: list[tuple[float, float, int]]) -> dict:
    names = {}
    speakers = []

    for _, _, speaker in sorted(turns):
        if speaker not in names:
            names[speaker] = f"Speaker {len(names) + 1}"
            speakers.append(names[speaker])

    # A long turn can overlap a shorter turn from another speaker. Keep all
    # active turns and choose the one with the largest overlap for each span.
    spans = []
    for segment in result["segments"]:
        spans.append(segment)
        spans.extend(segment.get("words", []))
    ordered = sorted(turns)
    active = []
    cursor = 0
    labeled = set()
    for span in sorted(spans, key=lambda item: item["start"]):
        start, end = span["start"], span["end"]
        while cursor < len(ordered) and ordered[cursor][0] < end:
            active.append(ordered[cursor])
            cursor += 1
        active = [turn for turn in active if turn[1] > start]
        overlaps = [(min(end, stop) - max(start, begin), speaker) for begin, stop, speaker in active]
        overlap, speaker = max(overlaps, default=(0, -1), key=lambda item: item[0])
        span["speaker"] = names[speaker] if overlap > 0 else None
        if span["speaker"]:
            labeled.add(span["speaker"])
    return {**result, "diarization": "automatic", "speakers": [speaker for speaker in speakers if speaker in labeled]}
