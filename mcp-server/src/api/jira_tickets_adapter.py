from api.schema import APIResponseModel, IssuesCountNGroup
from api.db_pool import DatabasePool
from psycopg2.extras import RealDictCursor

class JiraTicketsSQLAdapter:
    """Adapter for querying Jira tickets."""
    
    def query_data(self, project_key=None, status=None, priority=None, assignee=None, 
                   reporter=None, ticket_type=None, sprint_name=None, limit=100):
        """
        Query Jira tickets with fine-grained filters.
        
        Args:
            project_key: Filter by project key (orion-portal, aurora-search, etc.)
            status: Filter by status (Open, In Progress, In Review, Done, Closed)
            priority: Filter by priority (Highest, High, Medium, Low, Lowest)
            assignee: Filter by assignee name
            reporter: Filter by reporter name
            ticket_type: Filter by ticket type (Story, Task, Bug, Epic, Sub-task)
            sprint_name: Filter by sprint name
            limit: Maximum number of records to return
        """
        pool = DatabasePool.get_instance()
        
        query = "SELECT * FROM jira_tickets WHERE 1=1"
        params = []
        
        if project_key:
            query += " AND project_key ILIKE %s"
            params.append(f"%{project_key}%")
        
        if status:
            query += " AND status ILIKE %s"
            params.append(f"%{status}%")
        
        if priority:
            query += " AND priority ILIKE %s"
            params.append(f"%{priority}%")
        
        if assignee:
            query += " AND assignee ILIKE %s"
            params.append(f"%{assignee}%")
        
        if reporter:
            query += " AND reporter ILIKE %s"
            params.append(f"%{reporter}%")
        
        if ticket_type:
            query += " AND ticket_type ILIKE %s"
            params.append(f"%{ticket_type}%")
        
        if sprint_name:
            query += " AND sprint_name ILIKE %s"
            params.append(f"%{sprint_name}%")
        
        query += " ORDER BY created_date DESC LIMIT %s"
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
