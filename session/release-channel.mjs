export {
  normalizeReleaseChannelSource,
  parseReleaseChannelEntry,
  connectReleaseChannel,
  readVerifiedReleaseChannel,
  readVerifiedReleaseEntry,
  readVerifiedReleaseContent,
} from '../contract/release-channel-read.mjs';

/** @typedef {import('../contract/release-channel-read.mjs').ReleaseChannelSource} ReleaseChannelSource */
/** @typedef {import('../contract/release-channel-read.mjs').ReleaseChannelReadOptions} ReleaseChannelReadOptions */
/** @typedef {import('../contract/release-channel-read.mjs').ReleaseChannelEntry} ReleaseChannelEntry */
/** @typedef {import('../contract/release-channel-read.mjs').ReleaseChannelCut} ReleaseChannelCut */
/** @typedef {import('../contract/release-channel-read.mjs').ChannelCutSnapshot} ChannelCutSnapshot */
