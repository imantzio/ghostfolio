/** Narrow compatibility fixes for the pinned PineTS 0.13.1 runtime. */
export function preserveQualifiedSymbols(source) {
  let prefixes = 0,
    scalarSites = 0;
  let patched = source.replace(
    /typeof ([\w.]+)={2,3}"string"&&\1\.includes\(":"\)\?\1\.split\(":"\)\[1\]:\1/g,
    (_match, value) => {
      prefixes++;
      return value;
    }
  );
  // Scalar records represent values already available at openTime, not forming
  // candles. Select the latest published value instead of waiting for a future
  // candle close. The existing Pine gaps_on index-change logic remains intact.
  patched = patched.replace(
    /([$\w]+)\(([$\w]+),([$\w]+),([$\w]+)\.data\.openTime\.data,\4\.data\.closeTime\.data,([$\w]+),([$\w]+)\)/g,
    (call, _fn, open, _close, context) => {
      scalarSites++;
      return `(${context}.marketData?.[0]?.__scalarAvailability?__gfScalarIndex(${open},${context}.data.openTime.data):${call})`;
    }
  );
  if (prefixes !== 3 || scalarSites !== 2)
    throw Error(
      `Pinned PineTS compatibility sites changed (prefix ${prefixes}/3, scalar ${scalarSites}/2); review before upgrading`
    );
  return (
    patched +
    '\nfunction __gfScalarIndex(time,values){let lo=0,hi=values.length-1,found=-1;while(lo<=hi){const mid=(lo+hi)>>1;if(values[mid]<=time){found=mid;lo=mid+1;}else hi=mid-1;}return found;}\n'
  );
}

/** Preserve explicit scalar provenance through Vela's candle-shaped wire type. */
export function preserveScalarMarkers(source) {
  let count = 0;
  const patched = source.replace(
    /\{openTime:([$\w]+)\.time,open:\1\.open,high:\1\.high,low:\1\.low,close:\1\.close,volume:\1\.volume\?\?0\}/g,
    (match, bar) => {
      count++;
      return (
        match.slice(0, -1) +
        `,__scalarAvailability:${bar}.__scalarAvailability}`
      );
    }
  );
  if (count !== 1)
    throw Error(
      `Pinned Pine adapter scalar boundary changed (${count}/1); review before upgrading`
    );
  return patched;
}
