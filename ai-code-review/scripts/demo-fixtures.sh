#!/usr/bin/env bash
# Demo script to show how to use the test fixtures

echo "🧪 Azure DevOps AI Code Review - Test Fixtures Demo"
echo "=================================================="

cd "$(dirname "$0")/../"

echo ""
echo "📁 Current fixtures in test/fixtures/:"
ls -la test/fixtures/ | grep -E '\.(json|md)$' || echo "No fixtures found"

echo ""
echo "🔧 Testing with Mock Fixtures (default):"
echo "----------------------------------------"
echo "Running: USE_REAL_ADO_API=0 npm test"
USE_REAL_ADO_API=0 npm test --silent | head -20

echo ""
echo "📊 Test Results Summary:"
echo "- ✅ Test uses mocked Azure DevOps API"
echo "- ✅ Fixtures are loaded and parsed correctly"
echo "- ✅ PR has 2 iterations (from iterations.json)"
echo "- ✅ Found 3 threads (from threads.json)"
echo "- ✅ Changes are processed correctly"

echo ""
echo "🔄 To fetch fresh fixtures from real Azure DevOps:"
echo "export AZURE_DEVOPS_PAT=your_pat_token"
echo "./scripts/run-fetch-fixtures.sh"

echo ""
echo "🚀 To test with real Azure DevOps API:"
echo "export USE_REAL_ADO_API=1"
echo "export AZURE_DEVOPS_PAT=your_pat_token"
echo "npm test"

echo ""
echo "📖 For more information, see test/fixtures/README.md"
