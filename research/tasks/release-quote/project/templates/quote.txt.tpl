{{t.title}} {{number}}
{{customer}} {{t.dear}}

{{#each items}}
- {{name}}{{#if taxFree}} ({{t.taxFree}}){{/if}}: {{price}} x {{count}} = {{amount}}{{t.won}}
{{/each}}

{{> totals.txt}}
{{#if memo}}

{{t.memo}}: {{memo}}
{{/if}}
