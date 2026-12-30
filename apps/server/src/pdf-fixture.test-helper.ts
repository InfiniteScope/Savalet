// Includes a vector figure, a different number with the same prefix, and a
// page without a text layer. Every character here is synthetic.
export function paper() {
  const streams = [
    "BT /F1 14 Tf 40 660 Td (Figure 40: Unrelated plot) Tj 0 -80 Td (As seen in Fig. 4, the peaks coincide.) Tj ET",
    "0.2 0.6 0.5 rg 40 480 360 160 re f BT /F1 14 Tf 40 450 Td (Figure 4: Green panel) Tj ET",
    "BT /F1 14 Tf 40 600 Td (Figure 4 shows the response after cooling.) Tj ET",
    "0 0.4 0.5 rg 40 480 360 160 re f",
  ];
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 4 /Kids [4 0 R 6 0 R 8 0 R 10 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (const stream of streams) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] /Contents ${objects.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let file = "%PDF-1.4\n", xref = "0000000000 65535 f \n";
  objects.forEach((body, i) => {
    xref += String(file.length).padStart(10, "0") + " 00000 n \n";
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  return Buffer.from(file + `xref\n0 ${objects.length + 1}\n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`);
}
