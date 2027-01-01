# Greenhouse Serial Message Formatting

## Protocol notation

- Every command and reply ends with a newline (`\n`).
- Fields are separated by semicolons (`;`).
- `#` denotes an integer value unless another type is shown.
- `char` fields are single-character values.
- Measurement and applicable setting values sent by Arduino are integers representing the actual value multiplied by 100. IDs, ports, counters, flags, and timestamps are not scaled.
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
  configuration. The board acknowledges it with `ok\n`, followed by `cfgok\n`
  when configuration is complete.
- An environmental board that starts without configuration may send `dfcfg\n`
  after a delay when it falls back to its built-in settings to keep essential
  equipment operating. Show an alert and an ADMIN board indicator until `cfgok\n`
  reports that the requested configuration is in use.

## Plant moisture sensor controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `ap;s#;s#;b#;p#;mDry;mWet;mLow;mHigh\n` | sensor id: unsigned integer of the id of the sensor in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; dry calibration: float; wet calibration: float; desired low moisture: float; desired high moisture: float | Add a plant moisture sensor |
| `aw;s#;s#;b#;p#;emptyCal;fullCal\n` | sensor id: unsigned integer of the id of the sensor in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; emptyCal: float; fullCal: float | Add a water-level sensor with the floats of what is empty and full levels. |
| `aW;a#;s#;b#;r#\n` | Actuator id: unsigned integer of the id of the actuator in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer | Add a water pump actuator |
| `ca;s#;b#;r#;s\n` | Serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; state: `o` = on, `f` = off | Command an actuator on or off |
| `cs;command;s#;b#;p#;s#\n` | command of `m` to get a moisture reading and `w` to get a water level reading; Serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; sensor ID: unsigned integer of the id of the sensor in the database | Request a reading to varify sensor |
| `ce;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Clear a plant error |
| `di;device;id#\n` | Device type: `p` plant moisture sensor desire moisture configuration, `s` plant moisture sensor, `v` water valve actuator, `V` water pump actuator assignment, `w` water-level sensor, or `W` water pump actuator configuration; id in the database for the device/plant: unsigned integer from the database id | Request device/plant information |
| `dn\n` | None | Tells the board that the parser has finished sending configuration and the board can begin normal operation |
| `ip\n` | None | Initialize a new plant configuration. This removes all plants currently stored in Arduino memory |
| `pe;s#;state\n` | sensor Id: unsigned integer of the id of the sensor in the database; state: `1` = enable, `0` = disable | Enable or disable plant watering |
| `pt;i#\n` | Interval: unsigned integer in seconds | Set the interval between plant moisture sensor readings |
| `pv;s#;pot;plantType;b#;r#;wv#\n` | sensor Id: unsigned integer of the id of the sensor in the database; pot size: unsigned integer; plant type: unsigned integer; board number: unsigned integer; relay number: unsigned integer; water valve actuator id: unsigned integer for the actuator in the database | Configure a plant moisture sensor's water valve, pot type, and plant type |
| `rd;command;id#\n` | command of `p` for plant moisture sensor, `v` for water valve actuator, `w` for water level sensor, `W` for water pump actuator; sensor/actuator Id: unsigned integer of the id of the sensor in the database; | Remove a device |
| `re;s#;b#;re#\n` | Serial bus number: unsigned integer; board number: unsigned integer; relay-expander count: unsigned integer | Set the relay-expander count for a board on a serial bus |
| `sp;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Request data for a plant moisture sensor |
| `sw;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Request data for a water-level sensor |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: integers. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |
| `up;s#;p;s#;b#;p#;mDry;mWet;mLow;mHigh\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded value of `p`; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; dry calibration: float; wet calibration: float; desired low moisture: float; desired high moisture: float | Update a plant moisture sensor |
| `up;s#;v;pot;plantType;relayBoard;relay\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded value of `v`; pot size: unsigned integer; plant type: unsigned integer; relay board number: unsigned integer; relay number: unsigned integer | Update a plant's water valve sensor |
| `up;s#;w;a#\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded value of `w`; actuator id: unsigned integer of the id of the actuator in the database; | Update a plant's assigned water pump actuator |

### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `cs;value;s#\n` | value: unsigned integer; sensor Id: unsigned integer of the id of the sensor in the database; | Sensor reading request's response, value is decimal converted to integer |
| `pm;p#;value;wateringAttempt;timestamp\n` | sensor Id: unsigned integer of the id of the sensor in the database; voltage: unsigned integer; watering attempt: unsigned integer; Unix timestamp: unsigned long | Plant moisture sensor measurement and watering attempts, voltage is a decimal converted to integer, timestamp is in unix seconds  |
| `gw;s#;value;timestamp\n` | sensor Id: unsigned integer of the id of the sensor in the database; water level in cm: unsigned integer; Unix timestamp: unsigned long | Water-level sensor reading, water level is decimal converted to integer, timestamp is in unix seconds |
| `dp;p#;low;high\n` | sensor Id: unsigned integer of the id of the sensor in the database; desired low moisture: unsigned integer; desired high moisture: unsigned integer | Plant moisture desired settings for automated watering, values come back as decimal converted to integer |
| `ds;p#;serial#;board#;port#;dry;wet\n` | sensor Id: unsigned integer of the id of the sensor in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; dry calibration: unsigned integer; wet calibration: unsigned integer | Plant moisture sensor information, dry and wet are decimals converted to integers |
| `dv;a#;serial#;board#;relay#;potType;plantType\n` | actuator Id: unsigned integer of the id of the actuator in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; pot size: unsigned integer; plant type: unsigned integer | Plant water-valve actuator configuration information |
| `dw;p#;pump#\n` | sensor Id: unsigned integer of the id of the sensor in the database; water-pump id: unsigned integer of the id of the water pump actuator in the database; | Plant water-pump actuator assignment information |
| `dl;s#;serial#;board#;port#;empty;full\n` | sensor Id: unsigned integer of the id of the sensor in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; empty calibration: unsigned integer; full calibration: unsigned integer | Water-level sensor information, calibration values are decimals converted to integer |
| `dW;pump#;serial#;board#;relay#\n` | Water pump actuator id: unsigned integer of the id of the actuator in the database;; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; | Water-pump actuator information |
| `ok\n` | None | Message from controller to acknowledge valid message received |
| `cfgok\n` | None | Message from controller to acknowledge configuration is complete |

### Plant-controller error codes

| Code | Format | Description |
| --- | --- | --- |
| `P001` | `P001;[Sensor ID]\n` | Plant moisture sensor not found |
| `P002` | `P002;[Sensor ID]\n` | Water-level sensor not found |
| `P003` | `P003;[Actuator ID]\n` | Water pump actuator not found |
| `P004` | `P004;[Sensor ID];[Actuator ID]\n` | Plant moisture sensor does not have the specified water pump assigned |
| `P005` | `P005;[Sensor ID]\n` | Plant moisture sensor not found |
| `P006` | `P006;[Sensor ID]\n` | Plant moisture sensor reading failed its range check |
| `P007` | `P007;[Sensor ID]\n` | Plant moisture sensor is disconnected or open |
| `P008` | `P008;[Sensor ID]\n` | Plant moisture sensor voltage is high or shorted to voltage |
| `P009` | `P009;[Sensor ID]\n` | Plant moisture sensor voltage is low or shorted to ground |
| `P010` | `P010;[Sensor ID]\n` | Watering attempts exceeded the threshold; watering is disabled for the plant moisture sensor |
| `P011` | `P011\n` | Unable to add plant moisture sensor; maximum plant moisture sensor count reached |
| `P012` | `P012;[Sensor ID]\n` | Unable to add plant moisture sensor; plant moisture sensor ID already exists |
| `P013` | `P013;[Sensor ID]\n` | Unable to add water-level sensor; maximum sensor count reached |
| `P014` | `P014;[Sensor ID]\n` | Unable to add water-level sensor; sensor ID already exists |
| `P015` | `P015;[Actuator ID]\n` | Unable to add water pump; maximum pump count reached |
| `P016` | `P016;[Actuator ID]\n` | Unable to add water pump; pump ID already exists |
| `P017` | `P017;[Sensor ID]\n` | Unable to update plant moisture sensor; plant moisture sensor not found |
| `P018` | `P018;[Sensor ID]\n` | Unable to assign water valve; plant moisture sensor not found |
| `U100` | `U100\n` | Message timed out because no newline was received |
| `U101` | `U101;[the original message is returned]\n` | Invalid command along with the original message |
| `U102` | `U102;[the original message is returned]\n` | Invalid parsed data along with the original message |
| `U103` | `U103;[the original message is returned]\n` | Invalid date while setting time along with the original message |
| `U104` | `U104;[the original message is returned]\n` | Invalid time while setting time along with the original message |

## Environmental controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `aF;a#;z#;s#;b#;r#\n` | Actuator id: unsigned integer of the id of the actuator in the database; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer | Add a fan actuator to the environment zone |
| `ah;s#;d;z#;s#;b#;p#\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded as `d`; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer | Add a DHT22 humidity and temperature sensor |
| `ah;s#;c;z#;s#;b#;p#;ia\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded as `c`; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; ia: I2C address bytes | Add a CHT832x humidity and temperature sensor, ia format must be in `a;a` as a 2 char byte with each character as a hexidemical |
| `ah;s#;s;z#;s#;b#;p#;ia\n` | sensor Id: unsigned integer of the id of the sensor in the database; hardcoded as `s`; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; ia: I2C address bytes | Add an SHT45 humidity and temperature sensor, ia format must be in `a;a` as a 2 char byte with each character as a hexidemical |
| `aH;a#;z#;s#;b#;r#\n` | Actuator id: unsigned integer of the id of the actuator in the database; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer | Add a humidifier |
| `al;s#;z#;s#;b#;p#;ia\n` | sensor Id: unsigned integer of the id of the sensor in the database; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; ia: I2C address bytes | Add a luminosity sensor, ia format must be in `a;a` as a 2 char byte with each character as a hexidemical |
| `aL;a#;z#;s#;b#;r#\n` | Actuator id: unsigned integer of the id of the sensor in the database; environmental zone id: unsigned integer of the id of the environmental zone in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer | Add a light actuator |
| `aT;a#;stg;z#;s1#;b1#;r1#;s2#;b2#;r2#\n` | Actuator id: unsigned integer of the id of the sensor in the database; stage count: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; stage-1 serial bus number: unsigned integer; stage-1 board number: unsigned integer; stage-1 relay number: unsigned integer; stage-2 serial bus number: unsigned integer; stage-2 board number: unsigned integer; stage-2 relay number: unsigned integer | Add a heater with the various stage configuration, if it is a stage 1 heater with no stage 2, then 0 for the stage 2 values |
| `az;z#\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; | Add an environmental zone |
| `ca;s#;b#;r#;state\n` | serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; state: `1` = on, `0` = off | Command an environmental actuator on or off |
| `cC;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = on, `0` = off | Manually control environmental zone cooling |
| `ce;dt;id#\n` | Device type: `F` fan actuator, `H` humidifier actuator, `h` humidity/temperature sensor, `L` light actuator, `l` light sensor, or `T` heater actuator; sensor or actuator id: unsigned integer of the id in the database | Clear an actuator or sensor error |
| `cH;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; stage: `0` = off, `1` = stage 1, `2` = stage 2 | Manually control environmental zone heating actuator |
| `cM;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = on, `0` = off | Manually control environmental zone humidifier actuators (all for the zone specified) |
| `di;dt;id#\n` | Device type: `F` fan actuator, `H` humidifier actuator, `h` humidity/temperature sensor, `L` light actuator, `l` light sensor, or `T` heater actuator, or `z` environmental zone; sensor, actuator, or zone id: unsigned integer of the id in the database | Request actuator or sensor, or environmental zone information |
| `dn\n` | None | Tells the board that the parser has finished sending configuration and the board can begin normal operation |
| `ec;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = enable, `0` = disable | Enable or disable automatic environmental zone cooling actuator |
| `eh;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = enable, `0` = disable | Enable or disable automatic environmental zone heating actuator |
| `eH;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = enable, `0` = disable | Enable or disable automatic environmental zone humidity actuator |
| `eL;z#;state\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: `1` = enable, `0` = disable | Enable or disable automatic environmental zone light actuator |
| `Ht;z#;dh;dm;nh;nm\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; day hour: `0`–`23`; day minute: `0`–`59`; night hour: `0`–`23`; night minute: `0`–`59` | Set the day/night humidity schedule for the environmental zone |
| `rd;command;id#\n` | command: `F` fan actuator, `H` humidifier actuator, `h` humidity/temperature sensor, `L` light actuator, `l` light sensor, or `T` heater actuator, or `z` environmental zone; id: unsigned integer of the id in the database; | Remove an actuator, sensor, or environmental zone |
| `re;s#;b#;re#\n` | Serial bus number: unsigned integer; board number: unsigned integer; relay-expander count: unsigned integer | Set the relay-expander count for a board on a serial bus |
| `sC;z#;dco;dcf;nco;ncf\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; day cool-on: float; day cool-off: float; night cool-on: float; night cool-off: float | Set cooling temperatures for the environmental zone in farenheight |
| `sD;z#;dl#\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; desired luminosity: float | Set the light-trigger threshold for the environmental zone|
| `sh;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Request humidity data for a sensor |
| `sH;z#;dho;dhf;nho;nhf;s2td;s2d\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; day heat-on/off: floats; night heat-on/off: floats; stage-2 temperature differential: float; stage-2 delay: unsigned int seconds | Set heating temperatures and stage 2 behavior, use 0 for stage 2 fields if the heater only has stage 1 |
| `sl;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Request luminosity data for a sensor |
| `sL;z#;eh#;em#;dh#;dm#\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; enable hour: unsigned integer; enable minute: unsigned integer; disable hour: unsigned integer; disable minute: unsigned integer | Set the light enable and disable times for an environmental zone |
| `sM;z#;dh;nh\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; desired day humidity: float; desired night humidity: float | Set desired humidity for an environmental zone |
| `st;s#\n` | sensor Id: unsigned integer of the id of the sensor in the database; | Request temperature data for a sensor |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: ints. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |
| `Tt;z#;dh;dm;nh;nm\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; daytime hour: unsigned integer; daytime minute: unsigned integer; nighttime hour: unsigned integer; nighttime minute: integer | Set the day/night schedule for environmental zone, Hour is `0`–`23` |
| `zl;z#;interval\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; interval: unsigned long | Set the environmental zone light sensor reading interval in milliseconds (`0`–`4294967295`) |
| `zt;z#;interval\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; interval: unsigned long | Set the environmental zone humidity and temperature sensors reading interval in milliseconds (`0`–`4294967295`) |


### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `gh;s#;value;timestamp\n` | sensor Id: unsigned integer of the id of the sensor in the database; value: integer; Unix timestamp: unsigned long | Humidity reading with the value as decimal converted to integer of a percentage. Timestamp is in seconds. |
| `gl;s#;value;timestamp\n` | sensor Id: unsigned integer of the id of the sensor in the database; value: integer; Unix timestamp: unsigned long | Luminosity reading with the value as a decimal converted to integer in lux. Timestamp is in seconds. |
| `gt;s#;value;timestamp\n` | sensor Id: unsigned integer of the id of the sensor in the database; value: integer; Unix timestamp: unsigned long | Temperature reading in decimal converted to integer Fahrenheit. Timestamp is in seconds. |
| `gZ;z#;value;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; value: integer; Unix timestamp: unsigned long | Environmenta zone average temperature, value is decimal converted to integer of farenheight. Timestamp is in seconds. |
| `gH;z#;value;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; value: integer; Unix timestamp: unsigned long | Environmental zone average humidity, value is decimal converted to integer of percatage. Timestamp is in seconds. |
| `gL;z#;value;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; value: integer; Unix timestamp: unsigned long | Environmental zone average luminosity in lux, value is decimal converted to integer. Timestamp is in seconds. |
| `zF;z#;state;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: boolean; Unix timestamp: unsigned long | Environmental zone fan actuators' state. Boolean flag is in `on` or `off`. Timestamp is in seconds. |
| `zT;z#;stage;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; stage: integer; Unix timestamp: unsigned long | Environmental zone heater's current stage, stage is either `1`, `2`, or `0` for off. Timestamp is in seconds. |
| `zH;z#;state;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: boolean; Unix timestamp: unsigned long | Environmental zone humidifier actuators' state, Boolean flag is in `on` or `off`. Timestamp is in seconds. |
| `zL;z#;state;timestamp\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; state: boolean; Unix timestamp: unsigned long | Environmental zone light actuators' state, Boolean flag is in `on` or `off`. Timestamp is in seconds. |
| `dF;a#;s#;b#;r#;z#\n` | Actuator id: unsigned integer of the id of the actuator in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; | Fan actuator configuration information |
| `dT;a#;stg#;z#;stg1s#;stg1b#;stg1r#;stg2s#;stg2b#;stg2r#\n` | Actuator id: unsigned integer of the id of the actuator in the database; stages: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; stage-1 serial bus number: unsigned integer; stage-1 board number: unsigned integer; stage-1 relay number: unsigned integer; stage-2 serial bus number: unsigned integer; stage-2 board number: unsigned integer; stage-2 relay number: unsigned integer | Environmental zone heater actuator confirguration information |
| `dH;a#;s#;b#;r#;z#\n` | Actuator id: unsigned integer of the id of the actuator in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; | Humidifier actuator configuration information |
| `dh;s#;t;s#;b#;p#;z#;ia\n` | sensor Id: unsigned integer of the id of the sensor in the database; type: char; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; ia: I2C address bytes or '' | Humidity/temperature sensor configuration, ia format must be in `aa` as a 2 char byte with each character as a hexidemical or blank for DHT22 sensors |
| `dL;a#;s#;b#;r#;z#\n` | actuator Id: unsigned integer of the id of the actuator in the database; serial bus number: unsigned integer; board number: unsigned integer; relay number: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; | Light actuator configuration information |
| `dl;s#;s#;b#;p#;z#;ia\n` | sensor Id: unsigned integer of the id of the sensor in the database; serial bus number: unsigned integer; board number: unsigned integer; port number: unsigned integer; environmental zone id: unsigned integer of the id of the environmental zone in the database; ia: I2C address bytes | Light sensor configuration, ia format must be in `aa` as a 2 char byte with each character as a hexidemical |
| `dZ;z#;leh;lem;ldh;ldm;dth;dtm;nth;ntm;dhh;dhm;nhh;nhm;llt;dcn;dcf;ncn;ncf;dhn;dhf;nhn;nhf;stg2tdif;stg2tdel;dhv;nhv;zCa;zTa;zMa;zLm;zstg\n` | environmental zone id: unsigned integer of the id of the environmental zone in the database; light enable hour: unsigned integer; light enable minute: unsigned integer; light disable hour: unsigned integer; light disable minute: unsigned integer; day temperature hour: unsigned integer; day temperature minute: unsigned integer; night temperature hour: unsigned integer; night temperature minute: unsigned integer; day humidity hour: unsigned hour; day humidity minute: unsigned integer; night humidity hour: unsigned hour; night humidity minute: unsigned integer; light threshold: int; day cooling on: unsigned integer; day cooling off: unsigned integer; night cooling on: unsigned integer; night cooling off: unsigned integer; day heating on: unsigned integer; day heating off: unsigned integer; night heating on: unsigned integer; night heating off: unsigned integer; stage-2 temperature differential: integer; stage-2 temperature delay: integer; day humidity: integer; night humidity: integer; cooling auto flag: bool; heating auto flag: bool; humidity auto flag: bool; lighting mode: int; multi-stage heating flag: bool | Environmental zone configuration and status information, hours are in `0` - `23` |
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

| Code | Format | Description |
| --- | --- | --- |
| `E001` | `E001;[Environmental Zone id]\n` | Zone not found |
| `E002` | `E002;[Environmental Zone id]\n` | Unable to add zone; maximum zone count reached |
| `E003` | `E003;[Environmental Zone id]\n` | Unable to add zone; zone ID already exists |
| `E004` | `E004;[Fan actuator id]\n` | Fan actuator not found |
| `E005` | `E005;[Fan actuator id]\n` | Unable to add fan actuator; maximum fan actuator count reached |
| `E006` | `E006;[Fan actuator id]\n` | Unable to add fan actuator; fan actuator ID already exists |
| `E007` | `E007;[Heater actuator id]\n` | Heater actuator not found |
| `E008` | `E008;[Heater actuator id]\n` | Unable to add heater actuator; maximum heater actuator count reached |
| `E009` | `E009;[Heater actuator id]\n` | Unable to add heater actuator; heater actuator ID already exists |
| `E010` | `E010;[Humidifier actuator id]\n` | Humidifier actuator not found |
| `E011` | `E011;[Humidifier actuator id]\n` | Unable to add humidifier actuator; maximum humidifier actuator count reached |
| `E012` | `E012;[Humidifier actuator id]\n` | Unable to add humidifier actuator; humidifier actuator ID already exists |
| `E013` | `E013;[Humidity/temperature sensor id]\n` | Humidity/temperature sensor not found |
| `E014` | `E014;[Humidity/temperature sensor id]\n` | Unable to add humidity/temperature sensor; maximum humidity/temperature sensor count reached |
| `E015` | `E015;[Humidity/temperature sensor id]\n` | Unable to add humidity/temperature sensor; humidity/temperature sensor ID already exists |
| `E016` | `E016;[Light sensor id]\n` | Light sensor not found |
| `E017` | `E017;[Light sensor id]\n` | Unable to add light sensor; maximum sensor count reached |
| `E018` | `E018;[Light sensor id]\n` | Unable to add light sensor; sensor ID already exists |
| `E019` | `E019;[Light actuator id]\n` | Light actuator not found |
| `E020` | `E020;[Light actuator id]\n` | Unable to add light actuator; maximum light actuator count reached |
| `E021` | `E021;[Light actuator id]\n` | Unable to add light actuator; light actuator ID already exists |
| `E022` | `E022;[Environmental Zone id]\n` | Heating temperature not set; heat-on temperature must be lower than heat-off temperature |
| `E023` | `E023;[Environmental Zone id]\n` | Cooling temperature not set; cooling-on temperature must be greater than cooling-off temperature |
| `E024` | `E024;[Humidity/temperature sensor id]\n` | Unable to read humidity/temperature sensor |
| `E025` | `E025;[Light sensor id]\n` | Unable to read light sensor |
| `E026` | `E026;[Environmental Zone id]\n` | Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available for specified environmental zone. The user clears the affected sensor’s error to re-enable it. |
| `E027` | `E027;[Environmental Zone id]\n` | The board automatically switches to timer mode; eL enables sensor-and-timer automatic mode again. The user clears the affected sensor’s error to re-enable it. |
| `E028` | `E028;[Humidity/temperature sensor id]\n` | Unable to add humidity/temperature sensor; sensor type is invalid |
| `U100` | `U100\n` | Message timed out because no newline was received |
| `U101` | `U101;[the original message is returned]\n` | Invalid command along with the original message |
| `U102` | `U102;[the original message is returned]\n` | Invalid parsed data along with the original message |
| `U103` | `U103;[the original message is returned]\n` | Invalid date while setting time along with the original message |
| `U104` | `U104;[the original message is returned]\n` | Invalid time while setting time along with the original message |

## Window controller

### Commands sent to the Arduino

| Command | Fields | Description |
| --- | --- | --- |
| `am;wp;op;state\n` | Window position: `f`, `s`, or `t`; operation: `o` = open, `c` = close; state: `1` = automatic, `0` = manual only | Set automatic or manual mode for a window's operation at the specified position. |
| `cw;wp;op\n` | Window position: `a`, `f`, `s`, or `t`; operation: `o` = open, `c` = close, `s` = stop | Issue a manual command to a window's position, a = All, f = front, s = sides, t = top |
| `sa\n` | None | Request the current configuration for each window positions |
| `st;wp;ot;ct\n` | Window position: `f`, `s`, or `t`; open temperature: float; close temperature: float | Set window position's open and close temperatures in float |
| `sz;z#\n` | Environmental zone id: unsigned integer of the id of the environmental zone in the database; | Set the environmental zone for the window position controllers to know which temparature readings to use |
| `ts;year;month;day;hour;minute;second\n` | Year: 4 digits; month, day, hour, minute, and second: ints. Hour is `0`–`23`; leading zeroes are optional | Set the Arduino time |

### Replies from the Arduino

| Reply | Fields | Description |
| --- | --- | --- |
| `wc;wp;state;timestamp\n` | Window position: `f`, `s`, or `t`; state: `o` = open, `c` = closed; Unix timestamp: unsigned long | This is an automatic from the Arduino for when the window's positon has started to changed in response to the temparature threshold being met or a manual action to open or close the window. Timestamp is in seconds. |
| `wc;foa;fca;soa;sca;toa;tca\n` | Front open/close automatic flags: bool; side open/close automatic flags: bool; top open/close automatic flags: bool | Response to the `sa` window controller command with the current window configurations for the position. Boolean flags are in 1 is auto and 0 is manual |
| `ok\n` | None | Message from controller to acknowledge valid message received |

### Window-controller error codes

| Code | Format | Description |
| --- | --- | --- |
| `W001` | `W001\n` | Window open temperature must be greater than close temperature |
| `U100` | `U100\n` | Message timed out because no newline was received |
| `U101` | `U101;[the original message is returned]\n` | Invalid command along with the original message |
| `U102` | `U102;[the original message is returned]\n` | Invalid parsed data along with the original message |
| `U103` | `U103;[the original message is returned]\n` | Invalid date while setting time along with the original message |
| `U104` | `U104;[the original message is returned]\n` | Invalid time while setting time along with the original message |
