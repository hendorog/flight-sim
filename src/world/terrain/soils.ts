/**
 * Linear albedo of bare field soils (ploughed and tilled parcels, and the soil between young maize rows):
 * warm browns to tans, hue 35-47 degrees in sRGB. Blue sky light and the aerial perspective's blue in-scatter
 * pull a distant soil's hue down by 20 degrees or more, so redder browns read grey-mauve from the air.
 */
export const SOIL_ALBEDO = {
  moistLoam: [0.09, 0.07, 0.034],
  loam: [0.135, 0.106, 0.052],
  drySilt: [0.2, 0.17, 0.1],
  clay: [0.14, 0.096, 0.048],
  maizeDark: [0.11, 0.086, 0.043],
  maizeLight: [0.16, 0.134, 0.075],
} as const;
