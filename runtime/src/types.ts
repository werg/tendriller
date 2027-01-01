import type { RuntimeApi, RuntimeServices, RuntimeConfiguration, RuntimeLocalEventMap } from '../../contract/index.ts';
import type { SpeechStatus } from './voice/types';
export type TendrilConfig = RuntimeConfiguration;
/** The page's own events, and the ones runtime parts raise among themselves. */
export interface BusEvents extends RuntimeLocalEventMap { "mcp-sync": unknown; tts: SpeechStatus; tts_speaking: { speaking: boolean; completed: boolean; interrupted?: boolean; ducked?: boolean }; tts_duck: { ducked: boolean } }
export type Bus = {
  on<K extends keyof BusEvents>(type: K, fn: (payload: BusEvents[K]) => void): () => void;
  emit<K extends keyof BusEvents>(type: K, payload?: BusEvents[K]): void;
};
export interface RuntimeCore extends Pick<RuntimeServices, 'host' | 'application'> {
  bus: Bus;
  config: TendrilConfig;
  ready(): void;
}
declare global { interface Window { __TENDRIL__: TendrilConfig; tendril: RuntimeApi } }
