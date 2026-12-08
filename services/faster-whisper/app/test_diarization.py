import unittest

from .diarization import label_transcript


class SpeakerAlignmentTests(unittest.TestCase):
    def test_words_follow_separate_turns_in_one_channel(self):
        words = [
            {"start": 0.1, "end": 0.3},
            {"start": 2.7, "end": 3.6},
            {"start": 5.2, "end": 5.9},
        ]
        transcript = {"segments": [{"start": 0.0, "end": 5.9, "words": words}]}
        result = label_transcript(transcript, [(0.0, 2.5, 9), (2.5, 4.8, 3)])
        self.assertEqual(result["speakers"], ["Speaker 1", "Speaker 2"])
        self.assertEqual([word["speaker"] for word in words], ["Speaker 1", "Speaker 2", None])

    def test_largest_overlap_wins_without_inventing_a_speaker_in_silence(self):
        transcript = {"segments": [{"start": 2.5, "end": 3.3}, {"start": 6, "end": 7}]}
        result = label_transcript(transcript, [(0, 2.6, 4), (2.1, 4, 2)])
        self.assertEqual([segment["speaker"] for segment in result["segments"]], ["Speaker 2", None])
        self.assertEqual(result["speakers"], ["Speaker 2"])
