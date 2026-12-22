/*
 * TinyChart 1.2: a small SVG bar chart widget (vendored, don't modify).
 *
 *   const chart = TinyChart.create(element); // draws into `element`
 *   chart.setData([3, 1, 4]);               // redraws the bars
 *   chart.destroy();                        // removes the chart
 *
 * The chart owns everything inside `element` and keeps internal state
 * (selection, animation), so create it once per element and update it with
 * setData(). Each bar is an SVG <rect> with a data-value attribute.
 * TinyChart.instances is the number of charts created on this page.
 */
(function () {
  var SVG = 'http://www.w3.org/2000/svg';
  var created = 0;

  function create(element) {
    if (!element) throw new Error('TinyChart.create: element is required');
    created++;
    var id = created;
    element.innerHTML = '';
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('width', '320');
    svg.setAttribute('height', '120');
    svg.setAttribute('data-chart-id', String(id));
    element.appendChild(svg);
    var data = [];

    function draw() {
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      var max = Math.max.apply(null, data.concat([1]));
      var w = data.length ? 320 / data.length : 0;
      data.forEach(function (v, i) {
        var h = Math.round((v / max) * 110);
        var rect = document.createElementNS(SVG, 'rect');
        rect.setAttribute('x', String(i * w + 2));
        rect.setAttribute('y', String(120 - h));
        rect.setAttribute('width', String(Math.max(1, w - 4)));
        rect.setAttribute('height', String(h));
        rect.setAttribute('fill', '#4f6bed');
        rect.setAttribute('data-value', String(v));
        svg.appendChild(rect);
      });
    }

    return {
      id: id,
      setData: function (values) {
        if (!Array.isArray(values)) throw new Error('TinyChart.setData: expected an array');
        data = values.map(Number);
        draw();
      },
      destroy: function () {
        element.innerHTML = '';
      }
    };
  }

  window.TinyChart = {
    create: create,
    get instances() {
      return created;
    }
  };
})();
