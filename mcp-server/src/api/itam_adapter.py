from api.schema import APIResponseModel, IssuesCountNGroup
from api.db_pool import DatabasePool
from psycopg2.extras import RealDictCursor

class ITAMSQLAdapter:
    """Adapter for querying ITAM assets and configuration items."""
    
    def query_data(self, table_type='assets', asset_type=None, status=None, location=None, 
                   department=None, category=None, condition=None, environment=None, 
                   cloud_provider=None, region=None, os=None, limit=100):
        """
        Query ITAM data from itam_assets or itam_ci tables.
        
        Args:
            table_type: 'assets' or 'ci'
            # itam_assets filters:
            asset_type: Filter by asset type (Laptop, Switch, etc.)
            status: Filter by status (Active, In Storage, Retired)
            location: Filter by location
            department: Filter by department (HR, Sales, IT, etc.)
            category: Filter by category (Network, Peripheral, etc.)
            condition: Filter by condition (Good, Fair, Poor)
            # itam_ci filters:
            environment: Filter by environment (Dev, Prod, Staging)
            cloud_provider: Filter by cloud provider (AWS, Azure, On-Prem)
            region: Filter by region
            os: Filter by OS (Linux, Windows)
            limit: Maximum number of records to return
        """
        pool = DatabasePool.get_instance()
        
        if table_type == 'assets':
            query = "SELECT * FROM itam_assets WHERE 1=1"
            params = []
            
            if asset_type:
                query += " AND asset_type ILIKE %s"
                params.append(f"%{asset_type}%")
            
            if status:
                query += " AND status ILIKE %s"
                params.append(f"%{status}%")
            
            if location:
                query += " AND location ILIKE %s"
                params.append(f"%{location}%")
            
            if department:
                query += " AND department ILIKE %s"
                params.append(f"%{department}%")
            
            if category:
                query += " AND category ILIKE %s"
                params.append(f"%{category}%")
            
            if condition:
                query += " AND condition ILIKE %s"
                params.append(f"%{condition}%")
            
            query += " ORDER BY purchase_date DESC LIMIT %s"
            params.append(limit)
            
        else:  # ci
            query = "SELECT * FROM itam_ci WHERE 1=1"
            params = []
            
            if environment:
                query += " AND environment ILIKE %s"
                params.append(f"%{environment}%")
            
            if status:
                query += " AND status ILIKE %s"
                params.append(f"%{status}%")
            
            if cloud_provider:
                query += " AND cloud_provider ILIKE %s"
                params.append(f"%{cloud_provider}%")
            
            if region:
                query += " AND region ILIKE %s"
                params.append(f"%{region}%")
            
            if os:
                query += " AND os ILIKE %s"
                params.append(f"%{os}%")
            
            query += " ORDER BY created_at DESC LIMIT %s"
            params.append(limit)
        
        with pool.get_connection() as conn:
            cursor = conn.cursor(cursor_factory=RealDictCursor)
            cursor.execute(query, params)
            results = cursor.fetchall()
            cursor.close()
        
        return APIResponseModel(
            status='success',
            projectName_fromUser='all',
            projectsData={
                'format': 'table',
                'headers': list(results[0].keys()) if results else [],
                'rows': [dict(r) for r in results]
            },
            totalProjectCount=len(results),
            issueCount=IssuesCountNGroup(
                total_count_dict={'total': len(results)},
                project_level_counts={}
            )
        )
