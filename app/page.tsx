import LineChart from "./components/LineChart";

const tempData = {
  dates: ["Apr 27", "Apr 28", "Apr 29", "Apr 30", "May 1", "May 2", "May 3"],
  day:   [71.5, 72.1, 73.4, 74.0, 72.8, 73.6, 71.9],
  night: [68.2, 67.8, 69.0, 70.3, 69.7, 70.1, 70.0],
};

const humidityData = {
  dates: ["Apr 27", "Apr 28", "Apr 29", "Apr 30", "May 1", "May 2", "May 3"],
  day:   [30.5, 31.2, 29.7, 32.4, 30.1, 31.8, 29.5],
  night: [34.1, 35.3, 33.8, 36.0, 34.9, 33.5, 32.0],
};

export default function Home()
{
  const temp = 70.0;
  const avgDayTemp = 72.0;
  const avgNightTemp = 68.0;
  const humidity = 32.0;
  const avgDayHumidity = 35.0;
  const avgNightHumidity = 30.0;

  return (
    <div className="grid grid-cols-2 gap-4 p-4">
      {/* Temp */}
      <div className="flex flex-col items-center">
        <h2 className="text-lg font-semibold">Temperature</h2>
        <div className="grid grid-cols-3 gap-4 text-center">
          <div>
            <span className="text-4xl font-bold">{temp.toFixed(1)}°F</span>
            <p className="text-sm text-gray-500">current</p>
          </div>
          <div>
            <span className="text-4xl font-bold">{avgDayTemp.toFixed(1)}°F</span>
            <p className="text-sm text-gray-500">avg day</p>
          </div>
          <div>
            <span className="text-4xl font-bold">{avgNightTemp.toFixed(1)}°F</span>
            <p className="text-sm text-gray-500">avg night</p>
          </div>
        </div>
        <div className="w-full mt-4">
          <LineChart data={tempData} unit="°F" />
        </div>
        <div className="w-full mt-4 overflow-x-auto">
          <table className="w-full text-sm text-left border-collapse">
            <thead>
              <tr className="text-gray-400 uppercase text-xs tracking-wider border-b border-gray-700">
                <th className="py-2 px-3">Date</th>
                <th className="py-2 px-3 text-right">Day (°F)</th>
                <th className="py-2 px-3 text-right">Night (°F)</th>
                <th className="py-2 px-3 text-right">Diff</th>
              </tr>
            </thead>
            <tbody>
              {[...tempData.dates].reverse().map((date, i) => {
                const ri = tempData.dates.length - 1 - i;
                const diff = (tempData.day[ri] - tempData.night[ri]).toFixed(1);
                return (
                  <tr key={date} className="border-b border-gray-800 hover:bg-gray-800/40 transition-colors">
                    <td className="py-2 px-3 font-medium">{date}</td>
                    <td className="py-2 px-3 text-right text-blue-400">{tempData.day[ri].toFixed(1)}</td>
                    <td className="py-2 px-3 text-right text-green-400">{tempData.night[ri].toFixed(1)}</td>
                    <td className="py-2 px-3 text-right text-gray-400">+{diff}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {/* Humidity */}
      <div className="flex flex-col items-center">
        <h2 className="text-lg font-semibold">Humidity</h2>
        <div className="grid grid-cols-3 gap-4 text-center">
          <div>
            <span className="text-4xl font-bold">{humidity.toFixed(1)}%</span>
            <p className="text-sm text-gray-500">current</p>
          </div>
          <div>
            <span className="text-4xl font-bold">{avgDayHumidity.toFixed(1)}%</span>
            <p className="text-sm text-gray-500">avg day</p>
          </div>
          <div>
            <span className="text-4xl font-bold">{avgNightHumidity.toFixed(1)}%</span>
            <p className="text-sm text-gray-500">avg night</p>
          </div>
        </div>
        <div className="w-full mt-4">
          <LineChart data={humidityData} unit="%" />
        </div>
        <div className="w-full mt-4 overflow-x-auto">
          <table className="w-full text-sm text-left border-collapse">
            <thead>
              <tr className="text-gray-400 uppercase text-xs tracking-wider border-b border-gray-700">
                <th className="py-2 px-3">Date</th>
                <th className="py-2 px-3 text-right">Day (%)</th>
                <th className="py-2 px-3 text-right">Night (%)</th>
                <th className="py-2 px-3 text-right">Diff</th>
              </tr>
            </thead>
            <tbody>
              {[...humidityData.dates].reverse().map((date, i) => {
                const ri = humidityData.dates.length - 1 - i;
                const diff = (humidityData.night[ri] - humidityData.day[ri]).toFixed(1);
                return (
                  <tr key={date} className="border-b border-gray-800 hover:bg-gray-800/40 transition-colors">
                    <td className="py-2 px-3 font-medium">{date}</td>
                    <td className="py-2 px-3 text-right text-blue-400">{humidityData.day[ri].toFixed(1)}</td>
                    <td className="py-2 px-3 text-right text-green-400">{humidityData.night[ri].toFixed(1)}</td>
                    <td className="py-2 px-3 text-right text-gray-400">+{diff}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
