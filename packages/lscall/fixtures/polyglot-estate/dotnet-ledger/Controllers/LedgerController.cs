using DotnetLedger.Data;
using DotnetLedger.Models;
using Microsoft.AspNetCore.Mvc;

namespace DotnetLedger.Controllers;

[ApiController]
[Route("api/[controller]")]
public class LedgerController : ControllerBase
{
    private readonly LedgerDb _db;

    public LedgerController(LedgerDb db)
    {
        _db = db;
    }

    [HttpGet("{id:int}")]
    public async Task<ActionResult<LedgerEntry>> Get(int id)
    {
        var entry = await _db.LedgerEntries.FindAsync(id);
        if (entry == null) return NotFound();
        return Ok(entry);
    }
}
