import { buildChannelRedirectUrl, detectPreferredChannel } from './core/channelRouting';

const channel = detectPreferredChannel();
const targetUrl = buildChannelRedirectUrl(window.location.href, channel);
window.location.replace(targetUrl);
