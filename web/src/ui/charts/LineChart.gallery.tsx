import { defineGallery } from '../../gallery/registry';
import { LineChart } from './LineChart';
export default defineGallery({
  id: 'line-chart',
  title: 'Line chart',
  group: 'Charts',
  examples: [
    {
      name: 'Average and range with a missing day',
      render: () => {
        const dates = Array.from({ length: 7 }, (_, i) => '2026-12-0' + (i + 1));
        return (
          <LineChart
            title="Temperature change (°C)"
            dates={dates}
            rows={[2, -3, -1, 4, 0, 3, 2].flatMap((value, i) =>
              i === 4 ? [] : [{ date: dates[i]!, value, min: value - 1, max: value + 2 }],
            )}
          />
        );
      },
    },
  ],
});
