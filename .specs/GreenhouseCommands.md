# Greenhouse Serial Message Formatting

## Protocol notation

- Every command and reply ends with a newline (`\n`).
- Fields are separated by semicolons (`;`).
- `#` denotes an integer value unless another type is shown.
- `char` fields are single-character values.
- Numeric values sent by Arduino are integers representing the actual value multiplied by 100.
- Unix timestamps are integer seconds.

## Board readiness and acknowledgement

- Every board sends `ready\n` after the serial connection opens when it is ready
  for configuration. Wait for `ready` before sending the clock or settings.
- The window board receives its saved settings after `ready`; each configuration
  command receives `ok\n` or an error. No window `dn`/`cfgok` exchange is
  specified.
- The board pauses its normal buffer-filling while processing a command. A data
  request receives `ok\n` followed by its data reply; normal readings do not
  interleave with that reply. A failed request returns an error, which may be
  the response after `ok`.
- For plant and environmental boards, the parser sends `dn\n` after the
  configuration, and the board responds with `cfgok\n` only when configuration
  is complete; it does not also send `ok` for `dn`.
- An environmental board that starts without configuration may send `dfcfg\n`
  after a delay when it falls back to its built-in settings to keep essential
  equipment operating. Show an alert and an ADMIN board indicator until `cfgok\n`
  reports that the requested configuration is in use.

## Plant controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `ap;p#;s#;b#;p#;mDry;mWet;mLow;mHigh\n` | Plant: unsigned integer; serial bus: int; board: int; port: int; dry calibration: float; wet calibration: float; desired low moisture: float; desired high moisture: float | Add a plant |
| `aw;s#;s#;b#;p#\n` | Sensor: int; serial bus: int; board: int; port: int | Add a water-level sensor |
| `aW;W#;s#;b#;r#\n` | Water pump: int; serial bus: int; board: int; relay: int | Add a water pump |
| `ca;s#;b#;r#;s\n` | Serial bus: int; board: int; relay: int; state: `o` = on, `f` = off | Command an actuator on or off |
| `cs;m;s#;b#;p#;id\n` | Serial bus: int; board: int; port: int; calibration ID: int | Calibrate a moisture sensor |
| `cs;w;s#;b#;p#;id\n` | Serial bus: int; board: int; port: int; calibration ID: int | Calibrate a water-level sensor |
| `ce;p#\n` | Plant: int | Clear a plant error |
| `di;d;#\n` | Device type: `p` plant, `s` plant sensor, `v` water valve, `V` assigned water pump, `w` water-level sensor, or `W` water pump; device number: int | Request device information |
| `dn\n` | None | Tells the board that the parser has finished sending configuration and the board can begin normal operation |
| `ip\n` | None | Initialize a new plant configuration. This removes all plants currently stored in Arduino memory |
| `pe;p#;s\n` | Plant: int; state: `1` = enable, `0` = disable | Enable or disable plant watering |
| `pt;#\n` | Interval: int seconds | Set the interval between plant-moisture readings |
| `pv;p#;pot;plantType;b#;r#;wp#\n` | Plant: int; pot size: int; plant type: int; board: int; relay: int; water pump: int | Configure a plant's water valve and pump |
| `rd;p;p#\n` | Plant: int | Remove a plant |
| `rd;v;p#\n` | Plant: int | Remove the water valve assigned to a plant |
| `rd;w;w#\n` | Water-level sensor: int | Remove a water-level sensor |
| `rd;W;W#\n` | Water pump: int | Remove a water pump |
| `re;s#;b#;re#\n` | Serial bus: int; board: int; relay-expander count: int | Set the relay-expander count for a board on a serial bus |
| `sp;p#\n` | Plant: int | Request data for a plant |
| `sw;s#\n` | Sensor: int | Request data for a water-level sensor |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: integers. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |
| `up;p#;p;s#;b#;p#;mDry;mWet;mLow;mHigh\n` | Plant: int; serial bus: int; board: int; port: int; dry calibration: float; wet calibration: float; desired low moisture: float; desired high moisture: float | Update a plant |
| `up;p#;v;pot;plantType;relayBoard;relay\n` | Plant: int; pot size: int; plant type: int; relay board: int; relay: int | Update a plant's water valve |
| `up;p#;w;wp#\n` | Plant: int; water pump: int | Update a plant's assigned water pump |

### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `pm;p#;value;wateringAttempt;timestamp\n` | Plant: int; voltage: scaled integer; watering attempt: int; Unix timestamp: int | Plant moisture measurement and watering attempt |
| `gw;s#;value;timestamp\n` | Sensor: int; water level in cm: scaled integer; Unix timestamp: int | Water-level reading |
| `dp;plant#;low;high\n` | Plant: int; desired low moisture: scaled integer; desired high moisture: scaled integer | Plant moisture settings |
| `ds;plant#;serial#;board#;port#;dry;wet\n` | Plant: int; serial bus: int; board: int; port: int; dry calibration: scaled integer; wet calibration: scaled integer | Plant sensor information |
| `dv;plant#;serial#;board#;relay#;potType;plantType\n` | Plant: int; serial bus: int; board: int; relay: int; pot size: int; plant type: int | Plant water-valve information |
| `dw;plant#;pump#\n` | Plant: int; water-pump number: int | Plant water-pump assignment |
| `dl;sensor#;serial#;board#;port#;empty;full\n` | Sensor: int; serial bus: int; board: int; port: int; empty calibration: scaled integer; full calibration: scaled integer | Water-level sensor information |
| `dW;pump#;serial#;board#;relay#\n` | Water pump: int; serial bus: int; board: int; relay: int | Water-pump information |
| `ok\n` | None | Message from controller to acknowledge valid message received |
| `cfgok\n` | None | Message from controller to acknowledge configuration is complete |

### Plant-controller error codes

| Code | Parameters | Description |
| --- | --- | --- |
| `P001` | Plant | Plant not found |
| `P002` | Sensor | Water-level sensor not found |
| `P003` | Pump | Water pump not found |
| `P004` | Plant, pump | Plant does not have the specified water pump assigned |
| `P005` | Plant | Moisture sensor for plant not found |
| `P006` | Plant | Moisture sensor reading failed its range check |
| `P007` | Plant | Moisture sensor is disconnected or open |
| `P008` | Plant | Moisture sensor voltage is high or shorted to voltage |
| `P009` | Plant | Moisture sensor voltage is low or shorted to ground |
| `P010` | Plant | Watering attempts exceeded the threshold; watering is disabled for the plant |
| `P011` | None | Unable to add plant; maximum plant count reached |
| `P012` | Plant | Unable to add plant; plant number already exists |
| `P013` | Sensor | Unable to add water-level sensor; maximum sensor count reached |
| `P014` | Sensor | Unable to add water-level sensor; sensor number already exists |
| `P015` | Pump | Unable to add water pump; maximum pump count reached |
| `P016` | Pump | Unable to add water pump; pump number already exists |
| `P017` | Plant | Unable to update plant; plant not found |
| `P018` | Plant | Unable to assign water valve; plant not found |
| `U100` | None | Message timed out because no newline was received |
| `U101` | None | Invalid command; the original message is returned |
| `U102` | None | Invalid parsed data; the original message is returned |
| `U103` | None | Invalid date while setting time; the original message is returned |
| `U104` | None | Invalid time while setting time; the original message is returned |

## Environmental controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `aF;F#;z#;s#;b#;r#\n` | Fan: int; zone: int; serial bus: int; board: int; relay: int | Add a fan |
| `ah;s#;d;z#;s#;b#;p#\n` | Sensor: int; type: `d` DHT22; zone: int; serial bus: int; board: int; port: int | Add a DHT22 humidity and temperature sensor |
| `ah;s#;c;z#;s#;b#;p#;i1;i2\n` | Sensor: int; type: `c` CHT832x; zone: int; serial bus: int; board: int; port: int; I2C address bytes: 2 chars | Add a CHT832x humidity and temperature sensor |
| `ah;s#;s;z#;s#;b#;p#;i1;i2\n` | Sensor: int; type: `s` SHT45; zone: int; serial bus: int; board: int; port: int; I2C address bytes: 2 chars | Add an SHT45 humidity and temperature sensor |
| `aH;H#;z#;s#;b#;r#\n` | Humidifier: int; zone: int; serial bus: int; board: int; relay: int | Add a humidifier |
| `al;s#;z#;s#;b#;p#;i1;i2\n` | Sensor: int; zone: int; serial bus: int; board: int; port: int; I2C address bytes: 2 chars | Add a luminosity sensor |
| `aL;L#;z#;s#;b#;r#\n` | Light: int; zone: int; serial bus: int; board: int; relay: int | Add a light |
| `aT;T#;stg;z#;s1#;b1#;r1#;s2#;b2#;r2#\n` | Heater: int; stage count: int; zone: int; stage-1 serial bus/board/relay: ints; stage-2 serial bus/board/relay: ints (`0;0;0` for a one-stage heater) | Add a heater |
| `az;z#\n` | Zone: int | Add a zone |
| `ca;s#;b#;r#;s\n` | Serial bus: int; board: int; relay: int; state: `1` = on, `0` = off | Command an actuator on or off |
| `cC;z#;s\n` | Zone: int; state: `1` = on, `0` = off | Manually control zone cooling |
| `ce;d;#\n` | Device type: `F` fan, `H` humidifier, `h` humidity/temperature sensor, `L` light, `l` luminosity sensor, or `T` heater; device number: int | Clear a device or sensor error |
| `cH;z#;s\n` | Zone: int; stage: `0` = off, `1` = stage 1, `2` = stage 2 | Manually control zone heating |
| `cM;z#;s\n` | Zone: int; state: `1` = on, `0` = off | Manually control zone humidifiers |
| `di;d;#\n` | Device type: `F`, `H`, `h`, `L`, `l`, `T`, or `z`; device number: int | Request device or zone information |
| `dn\n` | None | Tells the board that the parser has finished sending configuration and the board can begin normal operation |
| `ec;z#;s\n` | Zone: int; state: `1` = enable, `0` = disable | Enable or disable automatic zone cooling |
| `eh;z#;s\n` | Zone: int; state: `1` = enable, `0` = disable | Enable or disable automatic zone heating |
| `eH;z#;s\n` | Zone: int; state: `1` = enable, `0` = disable | Enable or disable automatic zone humidity |
| `eL;z#;s\n` | Zone: int; state: `1` = enable, `0` = disable | Enable or disable automatic zone lighting |
| `Ht;z#;dh;dm;nh;nm\n` | Zone: int; day hour: `0`–`23`; day minute: `0`–`59`; night hour: `0`–`23`; night minute: `0`–`59` | Set the day/night humidity schedule |
| `rd;F;F#\n` | Fan: int | Remove a fan |
| `rd;h;h#\n` | Humidity/temperature sensor: int | Remove a humidity/temperature sensor |
| `rd;H;H#\n` | Humidifier: int | Remove a humidifier |
| `rd;l;l#\n` | Luminosity sensor: int | Remove a luminosity sensor |
| `rd;L;L#\n` | Light: int | Remove a light |
| `rd;T;T#\n` | Heater: int | Remove a heater |
| `rd;z;z#\n` | Zone: int | Remove a zone |
| `re;s#;b#;re#\n` | Serial bus: int; board: int; relay-expander count: int | Set a board's relay-expander count |
| `sC;z#;dco;dcf;nco;ncf\n` | Zone: int; day cool-on: float; day cool-off: float; night cool-on: float; night cool-off: float | Set cooling temperatures |
| `sD;z#;dl#\n` | Zone: int; desired luminosity: float | Set the light-trigger threshold |
| `sh;s#;id#\n` | Sensor: int; ID: int | Request humidity data for a sensor |
| `sH;z#;dho;dhf;nho;nhf;s2td;s2d\n` | Zone: int; day heat-on/off: floats; night heat-on/off: floats; stage-2 temperature differential: float; stage-2 delay: int seconds | Set heating temperatures and stage 2 behavior |
| `sl;s#;id#\n` | Sensor: int; ID: int | Request luminosity data for a sensor |
| `sL;z#;eh#;em#;dh#;dm#\n` | Zone: int; enable hour/minute: ints; disable hour/minute: ints | Set the light enable and disable times |
| `sM;z#;dh;nh\n` | Zone: int; desired day humidity: float; desired night humidity: float | Set desired humidity |
| `st;s#;id#\n` | Sensor: int; ID: int | Request temperature data for a sensor |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: ints. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |
| `Tt;z#;dh;dm;nh;nm\n` | Zone: int; day hour/minute: ints; night hour/minute: ints | Set the day/night temperature schedule |
| `zl;z#;#\n` | Zone: int; interval: int milliseconds (`0`–`4294967296`) | Set the zone light-reading interval |
| `zt;z#;#\n` | Zone: int; interval: int milliseconds (`0`–`4294967296`) | Set the zone humidity and temperature-reading interval |

For `sh`, `st`, and `sl`, the first argument (`s#`) is the configured sensor
number and the second (`id#`) is the sensor's database row ID. A reading or
sensor error reports the sensor number, not the database ID. For example,
sensor 5 stored as row 12 is requested with `st;5;12` and replies
`gt;5;value;timestamp`.

### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `gh;s#;value;timestamp\n` | Sensor: int; humidity: scaled integer percent; Unix timestamp: int | Humidity reading |
| `gl;s#;value;timestamp\n` | Sensor: int; luminosity: scaled integer lux; Unix timestamp: int | Luminosity reading |
| `gt;s#;value;timestamp\n` | Sensor: int; temperature: scaled integer degrees Fahrenheit; Unix timestamp: int | Temperature reading |
| `gZ;z#;value;timestamp\n` | Zone: int; average temperature: scaled integer degrees Fahrenheit; Unix timestamp: int | Zone temperature |
| `gH;z#;value;timestamp\n` | Zone: int; average humidity: scaled integer percent; Unix timestamp: int | Zone humidity |
| `gL;z#;value;timestamp\n` | Zone: int; average luminosity: scaled integer lux; Unix timestamp: int | Zone luminosity |
| `zF;z#;state;timestamp\n` | Zone: int; state: `on` or `off`; Unix timestamp: int | Zone fans state |
| `zT;z#;off;timestamp\n` | Zone: int; Unix timestamp: int | Zone heat off |
| `zT;z#;1;on;timestamp\n` | Zone: int; stage 1; Unix timestamp: int | Zone heating stage 1 on |
| `zT;z#;2;on;timestamp\n` | Zone: int; stage 2; Unix timestamp: int | Zone heating stage 2 on |
| `zH;z#;state;timestamp\n` | Zone: int; state: `on` or `off`; Unix timestamp: int | Zone humidifiers state |
| `dF;F#;s#;b#;r#;z#\n` | Fan: int; serial bus: int; board: int; relay: int; zone: int | Fan device information |
| `dT;T#;stg#;z#;stg1s#;stg1b#;stg1r#;stg2s#;stg2b#;stg2r#\n` | Heater: int; stages: int; zone: int; stage-1 serial bus/board/relay: ints; stage-2 serial bus/board/relay: ints | Heater device information |
| `dH;H#;s#;b#;r#;z#\n` | Humidifier: int; serial bus: int; board: int; relay: int; zone: int | Humidifier device information |
| `dh;s#;t;s#;b#;p#;z#;i1;i2\n` | Sensor: int; type: char; serial bus: int; board: int; port: int; zone: int; I2C address bytes: chars | Humidity/temperature sensor information |
| `dL;L#;s#;b#;r#;z#\n` | Light: int; serial bus: int; board: int; relay: int; zone: int | Light device information |
| `dl;s#;s#;b#;p#;z#;i1;i2\n` | Sensor: int; serial bus: int; board: int; port: int; zone: int; I2C address bytes: chars | Luminosity sensor information |
| `dZ;z#;leh;lem;ldh;ldm;dth;dtm;nth;ntm;dhh;dhm;nhh;nhm;llt;dcn;dcf;ncn;ncf;dhn;dhf;nhn;nhf;stg2tdif;stg2tdel;dhv;nhv;zCa;zTa;zMa;zLm;zstg\n` | Zone: int; light enable/disable time: hour/minute; day/night temperature time: hour/minute; day/night humidity time: hour/minute; luminosity threshold: int; day/night cooling on/off values: ints; day/night heating on/off values: ints; stage-2 temperature differential/delay: ints; day/night humidity set values: ints; cooling/heating/humidity auto flags: bool; lighting mode: int; multi-stage heating flag: bool | Zone configuration and status |
| `ok\n`   | None | Message from controller to acknowledge valid message received |
| `cfgok\n` | None | Message from controller to acknowledge configuration is complete |
| `dfcfg\n` | None | Message from controller is running a default configuration |

For `dZ`, each hour is 0–23 and each minute is 0–59. The luminosity
threshold, cooling and heating values, stage-2 temperature differential, and
humidity set values are multiplied by 100. The stage-2 delay is in seconds.
The `zCa`, `zTa`, `zMa`, and `zstg` flags are `0` or `1`. Lighting mode
`zLm` is `0` for automatic with sensors, `1` for automatic timer only, and
`2` for manual. A `zstg` value of `1` indicates two or more heating stages.

Example request: `di;z;1\n`

Example reply:
`dZ;1;0;0;0;0;0;0;0;0;0;0;0;0;0;9000;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0\n`

### Environmental-controller error codes

| Code | Parameters | Description |
| --- | --- | --- |
| `E001` | Zone | Zone not found |
| `E002` | Zone | Unable to add zone; maximum zone count reached |
| `E003` | Zone | Unable to add zone; zone number already exists |
| `E004` | Fan | Fan not found |
| `E005` | Fan | Unable to add fan; maximum fan count reached |
| `E006` | Fan | Unable to add fan; fan number already exists |
| `E007` | Heater | Heater not found |
| `E008` | Heater | Unable to add heater; maximum heater count reached |
| `E009` | Heater | Unable to add heater; heater number already exists |
| `E010` | Humidifier | Humidifier not found |
| `E011` | Humidifier | Unable to add humidifier; maximum humidifier count reached |
| `E012` | Humidifier | Unable to add humidifier; humidifier number already exists |
| `E013` | Sensor | Humidity/temperature sensor not found |
| `E014` | Sensor | Unable to add humidity/temperature sensor; maximum sensor count reached |
| `E015` | Sensor | Unable to add humidity/temperature sensor; sensor number already exists |
| `E016` | Sensor | Luminosity sensor not found |
| `E017` | Sensor | Unable to add luminosity sensor; maximum sensor count reached |
| `E018` | Sensor | Unable to add luminosity sensor; sensor number already exists |
| `E019` | Light | Light not found |
| `E020` | Light | Unable to add light; maximum light count reached |
| `E021` | Light | Unable to add light; light number already exists |
| `E022` | None | Heating temperature not set; heat-on temperature must be lower than heat-off temperature |
| `E023` | None | Cooling temperature not set; cooling-on temperature must be greater than cooling-off temperature |
| `E024` | Sensor | Unable to read humidity/temperature sensor |
| `E025` | Sensor | Unable to read luminosity sensor |
| `E026` | Zone | Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available |
| `E027` | Zone | Sensor-based automatic lighting was disabled; set the zone to timer mode |
| `E028` | Sensor | Unable to add humidity/temperature sensor; sensor type is invalid |
| `U100` | None | Message timed out because no newline was received |
| `U101` | None | Invalid command; the original message is returned |
| `U102` | None | Invalid parsed data; the original message is returned |
| `U103` | None | Invalid date while setting time; the original message is returned |
| `U104` | None | Invalid time while setting time; the original message is returned |

## Window controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `am;c;c;s\n` | Window position: `f`, `s`, or `t`; operation: `o` = open, `c` = close; state: `1` = automatic, `0` = manual only | Set automatic or manual mode for a window |
| `cw;c;c\n` | Window position: `a`, `f`, `s`, or `t`; operation: `o` = open, `c` = close, `s` = stop | Command a window |
| `sa\n` | None | Request the automatic configuration for each window |
| `st;c;f;f\n` | Window position: `f`, `s`, or `t`; open temperature: float; close temperature: float | Set window open and close temperatures |
| `sz;z#\n` | Zone: int | Set the zone for the window controller |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: ints. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |

### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `wc;c;c;timestamp\n` | Window position: `f`, `s`, or `t`; state: `o` = open, `c` = closed; Unix timestamp: int | Window-position update |
| `wc;foa;fca;soa;sca;toa;tca;timestamp\n` | Front open/close automatic flags: bool; side open/close automatic flags: bool; top open/close automatic flags: bool; Unix timestamp: int | Current window automatic-control configuration |

### Window-controller error codes

| Code | Parameters | Description |
| --- | --- | --- |
| `W001` | None | Window open temperature must be greater than close temperature |
| `U100` | None | Message timed out because no newline was received |
| `U101` | None | Invalid command; the original message is returned |
| `U102` | None | Invalid parsed data; the original message is returned |
| `U103` | None | Invalid date while setting time; the original message is returned |
| `U104` | None | Invalid time while setting time; the original message is returned |
| `ok\n` | None | Message from controller to acknowledge valid message received |
