import packageInfo from '../package.json' with { type: 'json' };

export const MCP_ICONS = [
  { src: 'https://tracepier.fun/brand/tracepier-icon.png', mimeType: 'image/png', sizes: ['512x512'] },
  { src: 'https://tracepier.fun/brand/tracepier-icon.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
];

export const MCP_SERVER_INFO = {
  name: 'tracepier',
  title: 'TracePier',
  version: packageInfo.version,
  websiteUrl: 'https://tracepier.fun',
  icons: MCP_ICONS,
};
