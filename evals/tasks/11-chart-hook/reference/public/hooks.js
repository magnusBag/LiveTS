// LiveTS client hook: one TinyChart per element, fed from its data-values attribute.
window.LiveTS = window.LiveTS || {};
window.LiveTS.hooks = window.LiveTS.hooks || {};
window.LiveTS.hooks.Chart = {
  mounted() {
    this.chart = window.TinyChart.create(this.el);
    this.draw();
  },
  updated() {
    this.draw();
  },
  destroyed() {
    this.chart.destroy();
  },
  draw() {
    const raw = this.el.dataset.values || '';
    this.chart.setData(raw ? raw.split(',').map(Number) : []);
  }
};
