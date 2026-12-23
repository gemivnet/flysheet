import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { parseG3xCsv } from '../src/parse/g3xParser.js';

/**
 * The header layout a G3X Touch really writes (GDU 460, software 9.14, log content
 * version 1.02): no '#' units row, but a row of long names with the units in
 * parentheses, then a row of short names in which some cells are blank. Values are made up.
 */
const { parameterMap } = loadConfig();

const COLS: [long: string, short: string, value: string][] = [
  ['Date (yyyy-mm-dd)', 'Lcl Date', '2026-12-31'],
  ['Time (hh:mm:ss)', 'Lcl Time', ''],
  ['UTC Time (hh:mm:ss)', 'UTC Time', '05:59:59'],
  ['UTC Offset (hh:mm)', 'UTCOfst', '-06:00'],
  ['Latitude (deg)', 'Latitude', '+41.6000000'],
  ['Longitude (deg)', 'Longitude', '-88.1000000'],
  ['GPS Altitude (ft)', 'AltGPS', '690'],
  ['GPS Fix Status', 'GPSfix', '3D-'],
  ['GPS Time of Week (sec)', '', '378408.2'],
  ['GPS Ground Speed (kt)', 'GndSpd', '61.5'],
  ['Baro Altitude (ft)', 'AltInd', '702'],
  ['Vertical Speed (ft/min)', 'VSpd', '-450'],
  ['Indicated Airspeed (kt)', 'IAS', '60.0'],
  ['Outside Air Temp (deg C)', 'OAT', '-3.5'],
  ['Oil Temp (deg F)', 'E1 OilT', '212'],
  ['Main Fuel Qty (gal)', 'FQty1', '15.5'],
  ['Oil Press (PSI)', 'E1 OilP', '55'],
  ['RPM', 'E1 RPM', '5012'],
  ['Volts M', 'Volts1', '13.8'],
  ['Amps', 'Amps1', '7'],
  ['Fuel Flow (gal/hour)', 'E1 FFlow', '4.4'],
  ['Coolant Temp (deg F)', 'E1 CoolT', '194'],
  ['CHT1 (deg F)', 'E1 CHT1', '68'],
  ['MAIN BUS (discrete)', '', '0'],
  ['EGT1 (deg F)', 'E1 EGT1', '1400'],
];
const INFO = '#airframe_info,log_version="1.00",log_content_version="1.02",product="GDU 460"';
const cell = (i: number) => COLS.map((c) => c[i]!).join(',');
const row = (time: string) => COLS.map((c) => (c[1] === 'Lcl Time' ? time : c[2])).join(',');

const parse = (lines: string[]) => parseG3xCsv(Readable.from([lines.join('\n') + '\n']), parameterMap);

const EXPECTED = {
  lat: 41.6,
  lon: -88.1,
  alt_gps_ft: 690,
  alt_msl_ft: 702,
  gs_kt: 61.5,
  vsi_fpm: -450,
  ias_kt: 60,
  oat_c: -3.5,
  fuel_qty_gal: 15.5,
  oil_press_psi: 55,
  rpm: 5012,
  volts: 13.8,
  amps: 7,
  fuel_flow_gph: 4.4,
};

describe('real G3X Touch header layout', () => {
  it('reads the long-name row, the short-name row and the units', async () => {
    const log = await parse([INFO, cell(0), cell(1), row('23:59:59')]);
    expect(log.samples).toHaveLength(1);
    const s = log.samples[0]!;
    expect(s.ts.toISOString()).toBe('2027-01-01T05:59:59.000Z');
    expect(s.values).toMatchObject(EXPECTED);
    expect(s.values.oil_temp_c).toBeCloseTo(100);
    expect(s.values.egt1_c).toBeCloseTo(760);
    // columns with a blank short name keep their long one, each under its own key
    expect(s.extra['GPS Time of Week (sec)']).toBe('378408.2');
    expect(s.extra['MAIN BUS (discrete)']).toBe('0');
    expect(s.extra['']).toBeUndefined();
  });

  it.each(['', '#'])('reads a file with only the long-name row (prefix "%s")', async (prefix) => {
    const log = await parse([INFO, prefix + cell(0), row('12:00:00'), row('12:00:01')]);
    expect(log.samples).toHaveLength(2);
    expect(log.samples[0]!.values).toMatchObject(EXPECTED);
  });

  it('reads bus voltage from a long name when the short one is blank (software 9.52)', async () => {
    const blank = cell(1).replace('Volts1', '');
    const log = await parse([INFO, cell(0).replace('Volts M', 'Volts'), blank, row('12:00:00')]);
    expect(log.samples[0]!.values.volts).toBe(13.8);
  });

  it('coolant temperature is not overwritten by CHT1 when a file has both', async () => {
    const log = await parse([INFO, cell(0), cell(1), row('12:00:00')]);
    expect(log.samples[0]!.values.coolant_temp_c).toBeCloseTo(90);
    expect(log.samples[0]!.extra['E1 CHT1']).toBe('68');
    expect(log.warnings.join()).toContain('E1 CHT1');
  });
});

describe('the end of a file the power was cut on', () => {
  const head = [INFO, cell(0), cell(1), row('12:00:00')];

  it('does not read a number cut in half as a value', async () => {
    const full = row('12:00:01');
    const cut = full.slice(0, full.indexOf('5012') + 2); // RPM 5012 written as "50"
    const last = (await parse([...head, cut])).samples.at(-1)!;
    expect(last.values.rpm).toBeNull();
    expect(last.values.oil_press_psi).toBe(55);
  });

  it('drops NUL filler, which Postgres cannot store', async () => {
    const full = row('12:00:01');
    const cut = full.slice(0, full.indexOf('378408') + 3) + '\0'.repeat(600);
    const log = await parse([...head, cut]);
    expect(JSON.stringify(log.samples)).not.toContain('\\u0000');
    expect(log.samples.at(-1)!.values.lat).toBe(41.6);
  });
});
