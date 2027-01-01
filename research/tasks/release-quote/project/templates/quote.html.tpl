<!doctype html>
<html lang="{{lang}}">
<head><meta charset="utf-8"><title>{{t.title}} {{number}}</title></head>
<body>
<h1>{{t.title}} {{number}}</h1>
<p>{{customer}} {{t.dear}}</p>
<table class="items">
<tr><th>{{t.item}}</th><th>{{t.price}}</th><th>{{t.count}}</th><th>{{t.amount}}</th></tr>
{{#each items}}
<tr><td>{{name}}{{#if taxFree}} ({{t.taxFree}}){{/if}}</td><td>{{price}}</td><td>{{count}}</td><td>{{amount}}</td></tr>
{{/each}}
</table>
{{> totals.html}}
{{#if memo}}
<p class="memo">{{t.memo}}: {{memo}}</p>
{{/if}}
</body>
</html>
