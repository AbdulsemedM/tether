import { Platform } from 'react-native';

export const Colors = {
  light: {
    text: '#14161A',
    textSecondary: '#5E6470',
    background: '#F6F5F2',
    card: '#FFFFFF',
    border: '#E4E2DC',
    // Cyan from the app icon, deepened so white text on it stays readable.
    accent: '#0E7490',
    accentText: '#FFFFFF',
    success: '#2E8B57',
    danger: '#C93C3C',
    warning: '#B7791F',
    code: '#F0EEE9',
  },
  dark: {
    text: '#ECEDEF',
    textSecondary: '#9BA1AC',
    // Near-black like the app icon.
    background: '#05080B',
    card: '#10161C',
    border: '#1F2A33',
    // The icon's cyan; dark text on it (white on cyan is hard to read).
    accent: '#22D3EE',
    accentText: '#04131A',
    success: '#4CC38A',
    danger: '#EF5F5F',
    warning: '#E3A53B',
    code: '#1F242D',
  },
} as const;

export type Theme = { [K in keyof typeof Colors.light]: string };

/** Same order as the coloured squares the agent uses in Telegram (🟦🟪🟧🟩🟨🟥🟫⬛), so a chat looks the same everywhere. */
export const ChatColors = ['#3B82F6', '#A855F7', '#F97316', '#22C55E', '#EAB308', '#EF4444', '#92400E', '#4B5563'];

export const Mono = Platform.select({ ios: 'Menlo', default: 'monospace' });

export const Space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
export const Radius = { sm: 8, md: 12, lg: 16, pill: 999 } as const;
