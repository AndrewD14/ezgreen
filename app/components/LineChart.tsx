"use client";

import dynamic from "next/dynamic";
import { ApexOptions } from "apexcharts";

const ReactApexChart = dynamic(() => import("react-apexcharts"), { ssr: false });

interface DayNightData {
  dates: string[];
  day: number[];
  night: number[];
}

interface LineChartProps {
  data: DayNightData;
  unit: string;
}

export default function LineChart({ data, unit }: LineChartProps) {
  const series = [
    {
      name: "Day",
      data: data.dates.map((d, i) => ({ x: d, y: data.day[i] })),
    },
    {
      name: "Night",
      data: data.dates.map((d, i) => ({ x: d, y: data.night[i] })),
    },
  ];

  const options: ApexOptions = {
    chart: {
      type: "line",
      toolbar: { show: false },
      zoom: { enabled: false },
    },
    xaxis: {
      type: "category",
      labels: { rotate: -45 },
    },
    yaxis: {
      labels: {
        formatter: (val) => `${val.toFixed(1)}${unit}`,
      },
    },
    stroke: {
      curve: "smooth",
      width: 2,
    },
    markers: { size: 5 },
    dataLabels: {
      enabled: true,
      formatter: (val: number) => `${val.toFixed(1)}${unit}`,
      style: { fontSize: "10px" },
      offsetY: -8,
    },
    tooltip: {
      shared: true,
      intersect: false,
      theme: "dark",
      y: {
        formatter: (val: number) => `${val.toFixed(1)}${unit}`,
      },
    },
  };

  return (
    <ReactApexChart
      type="line"
      series={series}
      options={options}
      height={300}
      width="100%"
    />
  );
}
