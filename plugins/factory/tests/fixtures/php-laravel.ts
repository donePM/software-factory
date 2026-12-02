// A Laravel app with Pest, a Vite front end, and a vendored package in vendor/.
export const phpLaravel: Record<string, string> = {
  'composer.json': '{"require":{"php":"^8.3","laravel/framework":"^11.0"},"require-dev":{"pestphp/pest":"^3.0"}}',
  'composer.lock': '{}',
  artisan: '',
  'package.json': '{"scripts":{"build":"vite build"}}',
  'vendor/acme/lib/composer.json': '{"name":"acme/lib"}',
}
