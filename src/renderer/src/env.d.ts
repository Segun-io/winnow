import type { WinnowApi } from '../../shared/api'

declare global {
  interface Window {
    winnow: WinnowApi
  }
}
