import { defineGallery } from '../../gallery/registry';
import { BarChart } from './BarChart';
export default defineGallery({
  id: 'bar-chart',
  title: 'Bar chart',
  group: 'Charts',
  examples: [
    {
      name: 'Daily totals',
      render: () => (
        <BarChart
          title="Runs"
          series={[{ label: 'Scheduled' }, { label: 'Manual' }]}
          rows={[4, 7, 12, 5, 9, 3, 4].map((value, i) => ({
            date: '2026-12-0' + (i + 1),
            values: [value, 2],
          }))}
        />
      ),
    },
  ],
});
