import { openNativePage } from '@tendriller/kit/native-page';
import { followCall } from '@tendriller/kit/media/call-agent';
import { definition, imports, topics } from './domain.ts';

type NativePageContext = Parameters<typeof openNativePage>[0] & {
  agent?: { handle?: string };
  report?: (event: Record<string, unknown>) => void;
};

/**
 * Native agent participant for a video conferencing page.
 * Default `mode: 'transcript'` follows per-person speaker-attributed transcripts with
 * zero media overhead. Switch to `mode: 'audio'` to receive per-speaker PCM audio via Werift.
 */
export async function openPage(context: NativePageContext) {
  const owner = await openNativePage(context, { definition, imports, topics });
  const mode = process.env.TENDRIL_CALL_AGENT_MODE === 'audio' ? 'audio' : 'transcript';
  let call: ReturnType<typeof followCall>;
  // The page is open from here on: a failure to follow the call must close it again, or the
  // next start finds this page's device store still held (BYTES_STORE_IN_USE).
  try {
    // The definition passed above binds `command`, which the session's type does not show
    call = followCall(owner.session as unknown as Parameters<typeof followCall>[0], {
      rtc: owner.rtc,
      handle: context.agent?.handle ?? 'scribe',
      mode,
      onUtterance(utterance) {
        context.report?.({
          state: 'call_utterance',
          speaker: utterance.displayName,
          speakerId: utterance.speakerId,
          text: utterance.text,
          addressedTo: utterance.addressedTo,
        });
      },
      onAudioTrack(speaker, audio) {
        context.report?.({ state: 'call_audio_track', speaker: speaker.displayName, speakerId: speaker.speakerId });
        // Consume raw `.rtp`, `.pcm({ sampleRate: 16000 })`, or `.utterances({ vad: true })` here.
        void audio;
      },
    });
  } catch (error) {
    await owner.close().catch(() => {});
    throw error;
  }
  const close = owner.close.bind(owner);
  return Object.assign(owner, {
    call,
    async close() {
      await call.close();
      await close();
    },
  });
}
