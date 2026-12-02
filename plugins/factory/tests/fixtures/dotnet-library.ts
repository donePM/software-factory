// A .NET class library: one project file without a solution, with two target frameworks.
export const dotnetLibrary: Record<string, string> = {
  'lib/Text.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>\n  </PropertyGroup>\n</Project>\n',
}
